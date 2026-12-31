// T-046: region mapping and residency guard (decision 0009). Unit tests of the pure rule, admission with a
// deployment region, the LLM adapter's own check, and a loopback call on the TAC ingress that is rejected
// for crossing regions without the tenant's opt-in.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdmissionControl, REJECT_TWIML } from "../../src/abuse/admission.js";
import { FakeAudit } from "../../src/adapters/fakes/services.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { OpenAiLlm } from "../../src/adapters/llm/openai.js";
import { InMemorySessionStore, SessionBacking } from "../../src/adapters/session/in-memory.js";
import { ExternalFailureError } from "../../src/errors/index.js";
import { createTacIngress, type TacIngress } from "../../src/ingress/tac-ingress.js";
import { createLogger } from "../../src/observability/log.js";
import { parseTenantConfig, regions, type Region, type TenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import {
  OPENAI_GLOBAL_BASE_URL,
  OPENAI_REGIONAL_BASE_URLS,
  OPENROUTER_GLOBAL_BASE_URL,
  callFlows,
  decideCallResidency,
  decideResidency,
  flowAllowed,
  llmEndpointFor,
  type FlowRegion,
} from "../../src/tenancy/region.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { createIngressHarness, demoSidA, publicBaseUrl, signForm, tokenA } from "../ingress/ingress-harness.js";
import { contextA } from "../orchestrator/harness.js";

function tenant(overrides: Record<string, unknown>): TenantConfig {
  return parseTenantConfig(demoTenantConfig(overrides));
}
const openAi = (regional: boolean) => ({ provider: "openai", model: "demo-model", api_key_ref: "secret:tenants/a/llm", regional_endpoint: regional });
const openRouter = { provider: "openrouter", model: "openai/gpt-4o-mini", api_key_ref: "secret:tenants/a/llm" };

describe("llmEndpointFor", () => {
  it("uses the tenant region's OpenAI domain only when the tenant asks for it", () => {
    for (const region of regions) {
      expect(llmEndpointFor(tenant({ region, llm: openAi(true) }).llm, region)).toEqual({ baseUrl: OPENAI_REGIONAL_BASE_URLS[region], region });
      expect(llmEndpointFor(tenant({ region, llm: openAi(false) }).llm, region)).toEqual({ baseUrl: OPENAI_GLOBAL_BASE_URL, region: "unknown" });
    }
    expect(OPENAI_REGIONAL_BASE_URLS).toEqual({ US: "https://us.api.openai.com/v1", EU: "https://eu.api.openai.com/v1", APAC: "https://au.api.openai.com/v1" });
  });
  it("gives OpenRouter and providers without an adapter no region", () => {
    expect(llmEndpointFor(tenant({ llm: openRouter }).llm, "US")).toEqual({ baseUrl: OPENROUTER_GLOBAL_BASE_URL, region: "unknown" });
    expect(llmEndpointFor(tenant({ llm: { provider: "anthropic", model: "demo", api_key_ref: "secret:a/b" } }).llm, "EU").region).toBe("unknown");
  });
  it("refuses regional_endpoint for a provider other than OpenAI when the config is loaded", () => {
    expect(() => tenant({ llm: { ...openRouter, regional_endpoint: true } })).toThrow(/llm\.regional_endpoint/);
  });
});

describe("residency rule", () => {
  const flowRegions: FlowRegion[] = [...regions, "unknown"];
  it("allows a flow only inside the tenant's region unless the tenant opted in", () => {
    for (const region of regions) {
      for (const flowRegion of flowRegions) {
        const flow = { kind: "llm" as const, region: flowRegion };
        expect(flowAllowed({ region, cross_region_opt_in: false }, flow)).toBe(flowRegion === region);
        expect(flowAllowed({ region, cross_region_opt_in: true }, flow)).toBe(true);
      }
    }
  });
  it("reports the first denied flow", () => {
    expect(
      decideResidency({ region: "EU", cross_region_opt_in: false }, [
        { kind: "processing", region: "EU" },
        { kind: "llm", region: "US" },
        { kind: "audit_seal", region: "unknown" },
      ]),
    ).toEqual({ allowed: false, flow: "llm", flowRegion: "US" });
  });
  it("checks processing and the LLM endpoint for a call", () => {
    const eu = tenant({ region: "EU", llm: openAi(true) });
    expect(callFlows(eu, "US")).toEqual([
      { kind: "processing", region: "US" },
      { kind: "llm", region: "EU" },
    ]);
    expect(decideCallResidency(eu, "EU")).toEqual({ allowed: true });
    expect(decideCallResidency(eu, "US")).toEqual({ allowed: false, flow: "processing", flowRegion: "US" });
    expect(decideCallResidency(tenant({ region: "EU", llm: openRouter }), "EU")).toEqual({ allowed: false, flow: "llm", flowRegion: "unknown" });
    expect(decideCallResidency(tenant({ region: "EU", llm: openRouter, cross_region_opt_in: true }), "US")).toEqual({ allowed: true });
    for (const deployment of regions as readonly Region[]) {
      expect(decideCallResidency(tenant({ region: "APAC", llm: openAi(true) }), deployment).allowed).toBe(deployment === "APAC");
    }
  });
});

describe("admission with a deployment region", () => {
  function setup(deploymentRegion: Region) {
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    const sessions = new InMemorySessionStore(new SessionBacking(), clock);
    const audit = new FakeAudit();
    const admission = new AdmissionControl({
      sessions,
      clock,
      audit,
      logger: createLogger({ level: "error", clock, sink: () => undefined }),
      limits: { callerCallsPerHour: 1, maxConcurrentCalls: 3, maxCallSeconds: 300 },
      deploymentRegion,
    });
    return { audit, admission };
  }
  const call = { callSid: `CA${"0".repeat(31)}1`, from: "+15005550199" };
  it("rejects a cross-region call without opt-in, audits it and counts nothing against the caller", async () => {
    const t = setup("US");
    const eu = tenant({ region: "EU", llm: openAi(true) });
    expect(await t.admission.admit(contextA, eu, call)).toEqual({ admitted: false, reason: "residency_blocked" });
    expect(t.audit.eventTypes(contextA.tenantId)).toEqual(["call_rejected"]);
    expect(JSON.stringify(t.audit.snapshot(contextA.tenantId))).toContain("residency_blocked");
    // The caller's hourly limit of 1 is still unused once the tenant opts in.
    expect(await t.admission.admit(contextA, tenant({ region: "EU", llm: openAi(true), cross_region_opt_in: true }), call)).toEqual({ admitted: true });
  });
  it("admits an in-region call", async () => {
    const t = setup("EU");
    expect(await t.admission.admit(contextA, tenant({ region: "EU", llm: openAi(true) }), call)).toEqual({ admitted: true });
  });
});

describe("LLM adapter residency check", () => {
  it("refuses to send when the endpoint region is not allowed, and sends to the regional domain when it is", async () => {
    const requested: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      requested.push(String(input));
      return Promise.resolve(new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 }));
    };
    const secrets = new InMemorySecrets().set(contextA.tenantId, "secret:tenants/a/llm", "synthetic-key");
    const request = { turn: "There was a spill", missingSlots: [], allowedTools: ["extract_incident_fields"] } as unknown as Parameters<OpenAiLlm["propose"]>[1];
    const eu = issueTenantContext({ tenantId: contextA.tenantId, tenantRef: contextA.tenantRef, region: "EU", correlationId: contextA.correlationId });

    const globalTenant = tenant({ region: "EU", llm: openAi(false) });
    const blocked = new OpenAiLlm({ secrets, llmConfigFor: () => Promise.resolve(globalTenant.llm), residencyFor: () => Promise.resolve(globalTenant), fetch: fakeFetch });
    await expect(blocked.propose(eu, request)).rejects.toBeInstanceOf(ExternalFailureError);
    expect(requested).toEqual([]);

    const regionalTenant = tenant({ region: "EU", llm: openAi(true) });
    const allowed = new OpenAiLlm({ secrets, llmConfigFor: () => Promise.resolve(regionalTenant.llm), residencyFor: () => Promise.resolve(regionalTenant), fetch: fakeFetch });
    await allowed.propose(eu, request);
    expect(requested).toEqual(["https://eu.api.openai.com/v1/responses"]);
  });
});

describe("residency on the TAC ingress (loopback)", () => {
  const ingress = createIngressHarness();
  let server: TacIngress;
  let port = 0;
  const previousAnalytics = process.env["TAC_ANALYTICS_DISABLED"];
  beforeAll(async () => {
    process.env["TAC_ANALYTICS_DISABLED"] = "true";
    // The harness tenant is a US tenant on OpenAI's global endpoint without opt-in; this deployment is EU.
    const admission = new AdmissionControl({
      sessions: ingress.h.deps.sessions,
      clock: ingress.h.clock,
      audit: ingress.h.audit,
      logger: ingress.h.deps.logger,
      limits: { callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300 },
      deploymentRegion: "EU",
    });
    server = createTacIngress({ ...ingress.baseDeps, admission, host: "127.0.0.1", port: 0 });
    port = await server.start();
  });
  afterAll(async () => {
    await server.stop();
    if (previousAnalytics === undefined) delete process.env["TAC_ANALYTICS_DISABLED"];
    else process.env["TAC_ANALYTICS_DISABLED"] = previousAnalytics;
  });
  it("answers a cross-region call with the unbilled busy <Reject> and audits why", async () => {
    const params = {
      AccountSid: demoSidA,
      CallSid: `CA${"0".repeat(30)}77`,
      From: "+15005550177",
      To: "+15005550100",
      CallStatus: "ringing",
      Direction: "inbound",
      ApiVersion: "2010-04-01",
    };
    const response = await fetch(`http://127.0.0.1:${String(port)}/twiml`, {
      method: "POST",
      headers: {
        "x-forwarded-host": publicBaseUrl.host,
        "x-forwarded-proto": "https",
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signForm(tokenA, `https://${publicBaseUrl.host}/twiml`, params),
      },
      body: new URLSearchParams(params),
    });
    expect(await response.text()).toBe(REJECT_TWIML);
    expect(ingress.h.audit.eventTypes(contextA.tenantId)).toEqual(["call_rejected"]);
    expect(ingress.h.logLines.join("\n")).toContain("residency_blocked");
  });
});
