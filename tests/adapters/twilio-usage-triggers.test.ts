// Decision 0025: the Twilio UsageTrigger lookup adapter with a fake fetcher (no network). Checks the credentials it
// passes, the field mapping, "not found", failures and the timeout. Synthetic values only.
import { describe, expect, it } from "vitest";
import { TwilioUsageTriggers, type FetchedTrigger, type TriggerFetcher } from "../../src/adapters/twilio/usage-triggers.js";
import { ExternalFailureError, ExternalTimeoutError } from "../../src/errors/index.js";
import { createIngressHarness, demoSidA } from "../ingress/ingress-harness.js";
import { configA, contextA } from "../orchestrator/harness.js";

const tenant = { context: contextA, config: configA };
const triggerSid = `UT${"0".repeat(31)}7`;
const fetched: FetchedTrigger = { accountSid: demoSidA, usageCategory: "totalprice", triggerBy: "price", triggerValue: "5.00", dateFired: new Date("2027-01-02T09:59:00.000Z") };

describe("TwilioUsageTriggers", () => {
  it("fetches with the tenant's API key and account, and maps the fields", async () => {
    const { secrets } = createIngressHarness();
    const seen: unknown[] = [];
    const fetcher: TriggerFetcher = (credentials, sid) => {
      seen.push({ ...credentials, sid });
      return Promise.resolve(fetched);
    };
    expect(await new TwilioUsageTriggers(secrets, fetcher).fetch(tenant, triggerSid)).toEqual({ ...fetched });
    expect(seen).toEqual([{ apiKey: "synthetic-api-key-a", apiSecret: "synthetic-api-secret-a", accountSid: configA.twilio_account_sid, sid: triggerSid }]);
  });

  it("maps a trigger that never fired to no fire time", async () => {
    const { secrets } = createIngressHarness();
    const result = await new TwilioUsageTriggers(secrets, () => Promise.resolve({ ...fetched, dateFired: null })).fetch(tenant, triggerSid);
    expect(result?.dateFired).toBeUndefined();
  });

  it("returns undefined when Twilio answers 404, and a failure for any other error", async () => {
    const { secrets } = createIngressHarness();
    const notFound = Object.assign(new Error("not found"), { status: 404 });
    expect(await new TwilioUsageTriggers(secrets, () => Promise.reject(notFound)).fetch(tenant, triggerSid)).toBeUndefined();
    const denied = Object.assign(new Error("denied"), { status: 401 });
    await expect(new TwilioUsageTriggers(secrets, () => Promise.reject(denied)).fetch(tenant, triggerSid)).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("gives up after the timeout", async () => {
    const { secrets } = createIngressHarness();
    const never: TriggerFetcher = () => new Promise<FetchedTrigger>(() => undefined);
    await expect(new TwilioUsageTriggers(secrets, never, 20).fetch(tenant, triggerSid)).rejects.toBeInstanceOf(ExternalTimeoutError);
  });
});
