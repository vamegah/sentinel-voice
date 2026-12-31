// Threat-model F-09, decision 0025: an unsigned UsageTrigger callback is confirmed with Twilio's REST API before it
// is recorded. A fake lookup stands in for Twilio (no network). Synthetic data only.
import { PrometheusExporter, PrometheusSerializer } from "@opentelemetry/exporter-prometheus";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { describe, expect, it } from "vitest";
import { ExternalTimeoutError } from "../../src/errors/index.js";
import { UNSIGNED_CONFIRMS_PER_TENANT_HOUR, UNSIGNED_MAX_AGE_MS, USAGE_TRIGGER_PATH, createUsageTriggerRoute } from "../../src/ingress/usage-trigger.js";
import type { TwilioRequest } from "../../src/ingress/verify.js";
import { CallMetrics, metricNames } from "../../src/observability/metrics.js";
import type { TenantResolverPort } from "../../src/ports/tenant-resolver.js";
import type { UsageTriggerLookupPort, UsageTriggerRecord } from "../../src/ports/usage-triggers.js";
import { configA, contextA } from "../orchestrator/harness.js";
import { createIngressHarness, demoSidA, demoSidB, publicBaseUrl, signForm, tokenA, unknownSid } from "./ingress-harness.js";

const triggerSid = `UT${"0".repeat(31)}7`;
const firedAt = new Date("2027-01-02T09:59:00.000Z");
function firing(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AccountSid: demoSidA,
    UsageTriggerSid: triggerSid,
    DateFired: "Sat, 02 Jan 2027 09:59:00 +0000",
    Recurring: "daily",
    UsageCategory: "totalprice",
    TriggerBy: "price",
    TriggerValue: "5.00",
    CurrentValue: "5.12",
    UsageRecordUri: "/2010-04-01/Accounts/ACXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX/Usage/Records/Today",
    IdempotencyToken: "synthetic-idempotency-token-0001",
    ...overrides,
  };
}
const unsigned = (params: Record<string, string>): TwilioRequest => ({ url: USAGE_TRIGGER_PATH, signature: undefined, body: { kind: "form", params } });
const realTrigger = (overrides: Partial<UsageTriggerRecord> = {}): UsageTriggerRecord => ({ accountSid: demoSidA, usageCategory: "totalprice", triggerBy: "price", triggerValue: "5.00", dateFired: firedAt, ...overrides });

class FakeLookup implements UsageTriggerLookupPort {
  readonly calls: string[] = [];
  result: UsageTriggerRecord | undefined | Error = realTrigger();
  fetch(_tenant: Parameters<UsageTriggerLookupPort["fetch"]>[0], sid: string): Promise<UsageTriggerRecord | undefined> {
    this.calls.push(sid);
    return this.result instanceof Error ? Promise.reject(this.result) : Promise.resolve(this.result);
  }
}

function setup(options: { region?: "US" | "EU"; confirm?: boolean } = {}) {
  const ingress = createIngressHarness();
  const reader = new PrometheusExporter({ preventServerStart: true });
  const metrics = new CallMetrics(new MeterProvider({ readers: [reader] }).getMeter("test"));
  const lookup = new FakeLookup();
  const tenants: TenantResolverPort = {
    resolveByAccountSid: async (sid, correlationId) => {
      const tenant = await ingress.tenants.resolveByAccountSid(sid, correlationId);
      return options.region === undefined ? tenant : { ...tenant, config: { ...tenant.config, region: options.region } };
    },
  };
  const route = createUsageTriggerRoute({
    publicBaseUrl,
    tenants,
    secrets: ingress.secrets,
    ids: ingress.h.deps.ids,
    logger: ingress.h.deps.logger,
    audit: ingress.h.audit,
    idempotency: ingress.h.deps.idempotency,
    metrics,
    ...(options.confirm === false ? {} : { confirm: { triggers: lookup, sessions: ingress.h.deps.sessions, clock: ingress.h.clock } }),
  });
  const scrape = async () => new PrometheusSerializer(undefined, false, undefined, true, true).serialize((await reader.collect()).resourceMetrics);
  const alerts = () => ingress.h.audit.snapshot(configA.tenant_id).filter((record) => record.event.eventType === "spend_alert");
  const rejectedCount = async (reason: string, tenant = "other") => {
    const line = (await scrape()).split("\n").find((entry) => entry.startsWith(`${metricNames.spendCallbackRejected}{tenant_ref="${tenant}",reason_code="${reason}"}`));
    return line === undefined ? 0 : Number(line.split(" ").at(-1));
  };
  return { ...ingress, route, lookup, alerts, rejectedCount };
}

describe("unsigned usage trigger callback (F-09, decision 0025)", () => {
  it("records a callback that Twilio's API confirms, once per firing whatever the token, and signals the missing signature", async () => {
    const t = setup();
    expect((await t.route(unsigned(firing()))).status).toBe(200);
    expect(t.lookup.calls).toEqual([triggerSid]);
    expect(t.alerts().map((record) => record.event.payload["verification"])).toEqual(["rest_fetch"]);
    // A Twilio retry, or a copy with another token, of the same firing adds nothing.
    expect((await t.route(unsigned(firing({ IdempotencyToken: "synthetic-idempotency-token-0002" })))).status).toBe(200);
    expect(t.alerts()).toHaveLength(1);
    expect(await t.rejectedCount("missing_signature")).toBe(2);
    const logs = t.h.logLines.join("\n");
    expect(logs).toContain("spend.callback_rejected");
    expect(logs).toContain("spend.alert");
    // No Twilio identifiers or the token in the log or the audit record.
    for (const value of [triggerSid, demoSidA, "synthetic-idempotency-token"]) {
      expect(logs).not.toContain(value);
      expect(JSON.stringify(t.alerts())).not.toContain(value);
    }
  });

  it("accepts the same trigger value written differently", async () => {
    const t = setup();
    t.lookup.result = realTrigger({ triggerValue: "5" });
    expect((await t.route(unsigned(firing()))).status).toBe(200);
  });

  it.each([
    ["another account", realTrigger({ accountSid: demoSidB })],
    ["another category", realTrigger({ usageCategory: "calls" })],
    ["another trigger field", realTrigger({ triggerBy: "count" })],
    ["another trigger value", realTrigger({ triggerValue: "6.00" })],
    ["a trigger that never fired", realTrigger({ dateFired: undefined })],
    ["a firing older than 15 minutes", realTrigger({ dateFired: new Date(new Date("2027-01-02T10:00:00.000Z").getTime() - UNSIGNED_MAX_AGE_MS - 1) })],
    ["a firing more than a minute in the future", realTrigger({ dateFired: new Date("2027-01-02T10:01:00.001Z") })],
    ["a trigger Twilio does not know", undefined],
  ])("refuses %s with 403 and records nothing", async (_label, result) => {
    const t = setup();
    t.lookup.result = result;
    expect((await t.route(unsigned(firing()))).status).toBe(403);
    expect(t.alerts()).toHaveLength(0);
    expect(await t.rejectedCount("unconfirmed", contextA.tenantRef)).toBe(1);
  });

  it("answers 503 when Twilio cannot answer, so Twilio retries, and records the retry once confirmed", async () => {
    const t = setup();
    t.lookup.result = new ExternalTimeoutError("twilio", 5000);
    expect((await t.route(unsigned(firing()))).status).toBe(503);
    expect(t.alerts()).toHaveLength(0);
    t.lookup.result = realTrigger();
    expect((await t.route(unsigned(firing()))).status).toBe(200);
    expect(t.alerts()).toHaveLength(1);
  });

  it("makes at most 10 lookups per tenant per hour", async () => {
    const t = setup();
    t.lookup.result = undefined;
    for (let n = 0; n < UNSIGNED_CONFIRMS_PER_TENANT_HOUR; n += 1) expect((await t.route(unsigned(firing()))).status).toBe(403);
    expect((await t.route(unsigned(firing()))).status).toBe(403);
    expect(t.lookup.calls).toHaveLength(UNSIGNED_CONFIRMS_PER_TENANT_HOUR);
    expect(await t.rejectedCount("confirm_limited", contextA.tenantRef)).toBe(1);
    t.h.clock.advance(3600 * 1000);
    await t.route(unsigned(firing()));
    expect(t.lookup.calls).toHaveLength(UNSIGNED_CONFIRMS_PER_TENANT_HOUR + 1);
  });

  it("does not look up triggers for a tenant outside the US", async () => {
    const t = setup({ region: "EU" });
    expect((await t.route(unsigned(firing()))).status).toBe(403);
    expect(t.lookup.calls).toHaveLength(0);
    expect(await t.rejectedCount("region_unsupported", contextA.tenantRef)).toBe(1);
  });

  it("does not look up triggers for an unknown account or a malformed callback", async () => {
    const t = setup();
    expect((await t.route(unsigned(firing({ AccountSid: unknownSid })))).status).toBe(403);
    expect((await t.route(unsigned(firing({ AccountSid: "not-a-sid" })))).status).toBe(403);
    expect((await t.route(unsigned(firing({ TriggerBy: "minutes" })))).status).toBe(400);
    expect(t.lookup.calls).toHaveLength(0);
  });

  it("never looks up a callback with a wrong signature, and counts it", async () => {
    const t = setup();
    const params = firing();
    expect((await t.route({ url: USAGE_TRIGGER_PATH, signature: "bm90LWEtc2lnbmF0dXJl", body: { kind: "form", params } })).status).toBe(403);
    expect(t.lookup.calls).toHaveLength(0);
    expect(await t.rejectedCount("bad_signature")).toBe(1);
    // A valid signature is still recorded without a lookup, as "signature".
    const url = `${publicBaseUrl.origin}${USAGE_TRIGGER_PATH}`;
    expect((await t.route({ url: USAGE_TRIGGER_PATH, signature: signForm(tokenA, url, params), body: { kind: "form", params } })).status).toBe(200);
    expect(t.lookup.calls).toHaveLength(0);
    expect(t.alerts().map((record) => record.event.payload["verification"])).toEqual(["signature"]);
  });

  it("refuses every unsigned callback when no confirmation lookup is configured", async () => {
    const t = setup({ confirm: false });
    expect((await t.route(unsigned(firing()))).status).toBe(403);
    expect(t.alerts()).toHaveLength(0);
  });
});
