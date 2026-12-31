// Lookup of one Twilio UsageTrigger, to confirm an unsigned spend alarm callback (threat-model F-09, decision 0025).
import type { ResolvedTenant } from "./tenant-resolver.js";

/** The fields of a UsageTrigger used to confirm a firing (https://www.twilio.com/docs/usage/api/usage-trigger). */
export interface UsageTriggerRecord {
  readonly accountSid: string;
  readonly usageCategory: string;
  readonly triggerBy: string;
  readonly triggerValue: string;
  /** When the trigger last fired; undefined if it never fired. */
  readonly dateFired: Date | undefined;
}

export interface UsageTriggerLookupPort {
  /**
   * Fetches the tenant's trigger with the tenant's own Twilio API key. Returns undefined when Twilio reports it
   * does not exist. Throws ExternalTimeoutError or ExternalFailureError when Twilio cannot answer.
   */
  fetch(tenant: ResolvedTenant, triggerSid: string): Promise<UsageTriggerRecord | undefined>;
}
