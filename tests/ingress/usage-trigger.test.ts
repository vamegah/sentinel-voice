// T-071 spend alarm receiver: the Twilio UsageTrigger callback (src/ingress/usage-trigger.ts; contracts/openapi/
// ingress.json usageTriggerFired; INT-47). Signed fixture requests, no network. Checks signature rejection, tenant
// from the Account SID only, one audit record and one count per firing (IdempotencyToken), 503 when it cannot be
// recorded, no Twilio identifiers in the audit record or the log, and that nothing limits calls. Synthetic data only.
import { PrometheusExporter, PrometheusSerializer } from "@opentelemetry/exporter-prometheus";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { USAGE_TRIGGER_PATH, createUsageTriggerRoute } from "../../src/ingress/usage-trigger.js";
import { CallMetrics, metricNames } from "../../src/observability/metrics.js";
import type { AuditPort } from "../../src/ports/services.js";
import type { TwilioRequest } from "../../src/ingress/verify.js";
import { configA, configB, contextA } from "../orchestrator/harness.js";
import { createIngressHarness, demoSidA, demoSidB, publicBaseUrl, signForm, tokenA, tokenB, unknownSid } from "./ingress-harness.js";

const url = `${publicBaseUrl.origin}${USAGE_TRIGGER_PATH}`;
const triggerSid = `UT${"0".repeat(31)}7`;

function firing(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AccountSid: demoSidA,
    UsageTriggerSid: triggerSid,
    DateFired: "Sat, 02 Jan 2027 10:00:00 +0000",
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

const signed = (params: Record<string, string>, token = tokenA): TwilioRequest => ({ url: USAGE_TRIGGER_PATH, signature: signForm(token, url, params), body: { kind: "form", params } });

function setup(audit?: (inner: AuditPort) => AuditPort) {
  const ingress = createIngressHarness();
  const reader = new PrometheusExporter({ preventServerStart: true });
  const metrics = new CallMetrics(new MeterProvider({ readers: [reader] }).getMeter("test"));
  const route = createUsageTriggerRoute({
    publicBaseUrl,
    tenants: ingress.tenants,
    secrets: ingress.secrets,
    ids: ingress.h.deps.ids,
    logger: ingress.h.deps.logger,
    audit: audit?.(ingress.h.audit) ?? ingress.h.audit,
    idempotency: ingress.h.deps.idempotency,
    metrics,
  });
  const scrape = async () => new PrometheusSerializer(undefined, false, undefined, true, true).serialize((await reader.collect()).resourceMetrics);
  const alerts = (tenantId: string) => ingress.h.audit.eventTypes(tenantId).filter((type) => type === "spend_alert").length;
  return { ...ingress, route, scrape, alerts };
}

describe("usage trigger callback: authentication", () => {
  it.each([
    ["a missing signature", undefined],
    ["an empty signature", ""],
    ["a wrong signature", "bm90LWEtc2lnbmF0dXJl"],
  ])("rejects %s with 403 and records nothing", async (_label, signature) => {
    const t = setup();
    const result = await t.route({ url: USAGE_TRIGGER_PATH, signature, body: { kind: "form", params: firing() } });
    expect(result.status).toBe(403);
    expect(t.alerts(configA.tenant_id)).toBe(0);
  });

  it("rejects altered parameters, another URL and an unknown Account SID with the same 403", async () => {
    const t = setup();
    const params = firing();
    const signature = signForm(tokenA, url, params);
    expect((await t.route({ url: USAGE_TRIGGER_PATH, signature, body: { kind: "form", params: { ...params, CurrentValue: "0.01" } } })).status).toBe(403);
    expect((await t.route({ url: USAGE_TRIGGER_PATH, signature: signForm(tokenA, "https://attacker.example.test/twilio/usage-trigger", params), body: { kind: "form", params } })).status).toBe(403);
    const unknown = firing({ AccountSid: unknownSid });
    expect((await t.route(signed(unknown))).status).toBe(403);
    expect(t.alerts(configA.tenant_id)).toBe(0);
  });

  it("takes the tenant from the signed Account SID: tenant B's token cannot record for tenant A", async () => {
    const t = setup();
    // Signed with B's token but naming A's account: A's token does not verify it.
    expect((await t.route(signed(firing(), tokenB))).status).toBe(403);
    // B's own firing is recorded under B only.
    expect((await t.route(signed(firing({ AccountSid: demoSidB }), tokenB))).status).toBe(200);
    expect(t.alerts(configB.tenant_id)).toBe(1);
    expect(t.alerts(configA.tenant_id)).toBe(0);
  });
});

describe("usage trigger callback: recording", () => {
  it("audits, counts and logs one firing, with no Twilio identifiers or token in the record or the log", async () => {
    const t = setup();
    expect(await t.route(signed(firing()))).toEqual({ status: 200, contentType: "text/plain", body: "" });
    expect(t.alerts(configA.tenant_id)).toBe(1);
    const record = t.h.audit.snapshot(configA.tenant_id).find((entry) => entry.event.eventType === "spend_alert");
    expect(record?.event.payload).toEqual({ usage_category: "totalprice", trigger_by: "price", trigger_value: "5.00", current_value: "5.12", recurring: "daily", verification: "signature" });
    expect(record?.event.callId).toBeUndefined();
    expect(record?.event.actor).toBe("system");
    const stored = JSON.stringify(record) + t.h.logLines.join("\n");
    expect(stored).not.toMatch(/\bUT[0-9a-fA-F]{32}\b|\bAC[0-9a-fA-F]{32}\b|synthetic-idempotency-token|Usage\/Records/);
    expect(t.h.logLines.some((line) => line.includes('"spend.alert"'))).toBe(true);
    expect(await t.scrape()).toContain(`${metricNames.spendAlerts}{tenant_ref="${configA.tenant_ref}",reason_code="price"} 1`);
    expect(await t.h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("records a repeated firing (same IdempotencyToken) once and answers 200 every time", async () => {
    const t = setup();
    for (let index = 0; index < 3; index += 1) expect((await t.route(signed(firing()))).status).toBe(200);
    expect(t.alerts(configA.tenant_id)).toBe(1);
    expect(await t.scrape()).toContain(`${metricNames.spendAlerts}{tenant_ref="${configA.tenant_ref}",reason_code="price"} 1`);
    // A new firing (next day) is a new record.
    expect((await t.route(signed(firing({ IdempotencyToken: "synthetic-idempotency-token-0002" })))).status).toBe(200);
    expect(t.alerts(configA.tenant_id)).toBe(2);
  });

  it("answers 503 when the firing cannot be recorded, and records it once on Twilio's retry", async () => {
    let fail = true;
    const t = setup((inner) => ({
      append: (context, event) => {
        if (fail) {
          fail = false;
          return Promise.reject(new Error("synthetic database outage"));
        }
        return inner.append(context, event);
      },
      verify: (context) => inner.verify(context),
    }));
    expect((await t.route(signed(firing()))).status).toBe(503);
    expect(t.alerts(configA.tenant_id)).toBe(0);
    expect((await t.route(signed(firing()))).status).toBe(200);
    expect(t.alerts(configA.tenant_id)).toBe(1);
    expect(t.h.logLines.join("\n")).not.toContain("synthetic database outage");
  });

  it.each([
    ["a missing IdempotencyToken", { IdempotencyToken: "" }],
    ["an unknown TriggerBy", { TriggerBy: "minutes" }],
    ["a non-numeric CurrentValue", { CurrentValue: "lots" }],
    ["a malformed UsageTriggerSid", { UsageTriggerSid: "UT123" }],
    ["a category with spaces", { UsageCategory: "total price" }],
  ])("answers a correctly signed firing with %s with 400 and records nothing", async (_label, overrides) => {
    const t = setup();
    const params = firing(overrides as Record<string, string>);
    expect((await t.route(signed(params))).status).toBe(400);
    expect(t.alerts(configA.tenant_id)).toBe(0);
  });

  it("never touches admission or call state (alert only)", async () => {
    const t = setup();
    const before = JSON.stringify([...t.h.backing.entries.entries()]);
    await t.route(signed(firing()));
    expect(JSON.stringify([...t.h.backing.entries.entries()])).toBe(before);
  });
});

describe("usage trigger contract", () => {
  const openapi = JSON.parse(readFileSync(join(process.cwd(), "contracts", "openapi", "ingress.json"), "utf8")) as {
    components: { schemas: Record<string, Record<string, unknown>> };
    paths: Record<string, unknown>;
  };

  it("documents the route and accepts the synthetic firing", () => {
    expect(openapi.paths[USAGE_TRIGGER_PATH]).toBeDefined();
    const schema = openapi.components.schemas["UsageTriggerCallback"] ?? {};
    expect(schema["additionalProperties"]).toBe(true);
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(schema);
    expect(validate(firing()), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(firing({ TriggerBy: "minutes" }))).toBe(false);
  });
});
