// Twilio REST adapter for UsageTriggerLookupPort (threat-model F-09, decision 0025). Fetches
// GET /2010-04-01/Accounts/{AccountSid}/Usage/Triggers/{Sid}.json with the tenant's API key through the twilio
// SDK (5.13.1: client.api.v2010.accounts(sid).usage.triggers(sid).fetch(); fields per
// https://www.twilio.com/docs/usage/api/usage-trigger, read 2026-12-31). Only US tenants (us1, the SDK default):
// regional REST credentials are UNVERIFIED (D-07), so other regions are refused by the caller before this runs.
// A live fetch has not been made; behavior against real Twilio is UNVERIFIED.
import twilio from "twilio";
import { ExternalFailureError, ExternalTimeoutError } from "../../errors/index.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { ResolvedTenant } from "../../ports/tenant-resolver.js";
import type { UsageTriggerLookupPort, UsageTriggerRecord } from "../../ports/usage-triggers.js";

/** Owner approved 2026-12-31: a lookup that takes longer is treated as unavailable. */
export const USAGE_TRIGGER_FETCH_TIMEOUT_MS = 5000;

/** The part of a fetched TriggerInstance this adapter reads. */
export interface FetchedTrigger {
  readonly accountSid: string;
  readonly usageCategory: string;
  readonly triggerBy: string;
  readonly triggerValue: string;
  readonly dateFired: Date | null;
}

/** Builds the fetch for one trigger; tests pass a fake so nothing reaches Twilio. */
export type TriggerFetcher = (credentials: { apiKey: string; apiSecret: string; accountSid: string }, triggerSid: string) => Promise<FetchedTrigger>;

export const twilioTriggerFetcher: TriggerFetcher = async (credentials, triggerSid) => {
  const client = twilio(credentials.apiKey, credentials.apiSecret, { accountSid: credentials.accountSid, timeout: USAGE_TRIGGER_FETCH_TIMEOUT_MS, autoRetry: false });
  return await client.api.v2010.accounts(credentials.accountSid).usage.triggers(triggerSid).fetch();
};

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && (error as { status: unknown }).status === 404;
}

export class TwilioUsageTriggers implements UsageTriggerLookupPort {
  constructor(
    private readonly secrets: SecretsPort,
    private readonly fetcher: TriggerFetcher = twilioTriggerFetcher,
    private readonly timeoutMs: number = USAGE_TRIGGER_FETCH_TIMEOUT_MS,
  ) {}

  async fetch(tenant: ResolvedTenant, triggerSid: string): Promise<UsageTriggerRecord | undefined> {
    const credentials = tenant.config.twilio_credentials;
    const [apiKey, apiSecret] = await Promise.all([
      this.secrets.resolve(tenant.context, credentials.api_key_ref),
      this.secrets.resolve(tenant.context, credentials.api_secret_ref),
    ]);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ExternalTimeoutError("twilio", this.timeoutMs)), this.timeoutMs);
    });
    try {
      const fetched = await Promise.race([this.fetcher({ apiKey, apiSecret, accountSid: tenant.config.twilio_account_sid }, triggerSid), timeout]);
      const fired = fetched.dateFired instanceof Date && !Number.isNaN(fetched.dateFired.getTime()) ? fetched.dateFired : undefined;
      return { accountSid: fetched.accountSid, usageCategory: fetched.usageCategory, triggerBy: fetched.triggerBy, triggerValue: fetched.triggerValue, dateFired: fired };
    } catch (error) {
      if (error instanceof ExternalTimeoutError) throw error;
      if (isNotFound(error)) return undefined;
      throw new ExternalFailureError("twilio");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
