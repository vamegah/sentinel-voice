// T-043: ServiceNow and JSM adapters against local mock servers (D-09: mock-tested only). The mocks follow
// the documented request and response shapes (INT-34, INT-35), check basic auth, and keep records in memory.
// Credentials are synthetic.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { JsmTicketing, jsmMarker } from "../../src/adapters/ticketing/jsm.js";
import { TicketingRouter } from "../../src/adapters/ticketing/router.js";
import { ServiceNowTicketing } from "../../src/adapters/ticketing/servicenow.js";
import { ExternalFailureError, ExternalTimeoutError } from "../../src/errors/index.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import { TicketRetryWorker } from "../../src/orchestrator/ticket-retry.js";
import { parseTenantConfig, type TenantConfig } from "../../src/tenancy/config.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { contextA, createHarness, extract } from "../orchestrator/harness.js";

const snowAuth = `Basic ${Buffer.from("sv_integration:synthetic-password").toString("base64")}`;
const jsmAuth = `Basic ${Buffer.from("bot@example.test:synthetic-api-token").toString("base64")}`;
const key = "a".repeat(64);
const payload = {
  schema_version: "1.0.0",
  idempotency_key: key,
  report_id: "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b",
  report_version: 1,
  correlation_id: "0f1e2d3c-4b5a-4968-8776-655443322110",
  created_at: "2027-01-02T10:00:00.000Z",
  reporter_token: "tok_EMPA0000000000000001",
  severity: { level: "S1", matrix_version: "1.0.0", review_flag: false },
  escalated: false,
  incident: { location: "Tank farm", hazard_type: "chemical leak", people_involved: { count: 2, injured_count: 1 }, immediate_risk: "yes", corrective_action_taken: "Area evacuated" },
};

interface MockState {
  snow: Record<string, unknown>[];
  jsm: { issueKey: string; serviceDeskId: unknown; requestTypeId: unknown; requestFieldValues: { fieldId: string; value: unknown }[] }[];
  /** When set, the next POST is stored but answered only after this many milliseconds. */
  delayNextPost?: number;
  requests: number;
}

const state: MockState = { snow: [], jsm: [], requests: 0 };
let server: Server;
let base = "";

function reply(response: ServerResponse, status: number, body: unknown, delayMs = 0): void {
  const send = () => {
    if (response.destroyed) return;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (delayMs > 0) setTimeout(send, delayMs).unref();
  else send();
}

function handle(request: IncomingMessage, response: ServerResponse, raw: string): void {
  state.requests += 1;
  const url = new URL(request.url ?? "/", "http://mock");
  const auth = request.headers.authorization;
  const delay = request.method === "POST" ? (state.delayNextPost ?? 0) : 0;
  if (request.method === "POST") delete state.delayNextPost;
  if (url.pathname === "/api/now/table/incident") {
    if (auth !== snowAuth) return reply(response, 401, { error: { message: "User Not Authenticated" } });
    if (request.method === "GET") {
      const query = url.searchParams.get("sysparm_query") ?? "";
      const wanted = query.startsWith("correlation_id=") ? query.slice("correlation_id=".length) : undefined;
      const limit = Number(url.searchParams.get("sysparm_limit") ?? "100");
      return reply(response, 200, { result: state.snow.filter((row) => row["correlation_id"] === wanted).slice(0, limit) });
    }
    const body = JSON.parse(raw) as Record<string, unknown>;
    const record = { ...body, number: `INC${String(state.snow.length + 1).padStart(7, "0")}`, sys_id: `${String(state.snow.length + 1).padStart(32, "0")}` };
    state.snow.push(record);
    return reply(response, 201, { result: record }, delay);
  }
  if (url.pathname === "/rest/servicedeskapi/request") {
    if (auth !== jsmAuth) return reply(response, 401, { errorMessage: "Unauthorized" });
    if (request.method === "GET") {
      const term = url.searchParams.get("searchTerm") ?? "";
      const values = state.jsm.filter((entry) => entry.requestFieldValues.some((field) => field.fieldId === "summary" && String(field.value).includes(term)));
      return reply(response, 200, { size: values.length, start: 0, limit: 50, isLastPage: true, values });
    }
    const body = JSON.parse(raw) as { serviceDeskId: unknown; requestTypeId: unknown; requestFieldValues: Record<string, unknown> };
    const entry = {
      issueKey: `HELPDESK-${String(state.jsm.length + 1)}`,
      serviceDeskId: body.serviceDeskId,
      requestTypeId: body.requestTypeId,
      requestFieldValues: Object.entries(body.requestFieldValues).map(([fieldId, value]) => ({ fieldId, value })),
    };
    state.jsm.push(entry);
    return reply(response, 201, entry, delay);
  }
  reply(response, 404, {});
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => handle(request, response, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  state.snow = [];
  state.jsm = [];
  state.requests = 0;
  delete state.delayNextPost;
});

const snowConfig = (): TenantConfig =>
  parseTenantConfig(demoTenantConfig({ ticketing: { kind: "servicenow", endpoint_ref: "secret:tenants/a/snow-url", credentials_ref: "secret:tenants/a/snow-login" } }));
const jsmConfig = (): TenantConfig =>
  parseTenantConfig(
    demoTenantConfig({ ticketing: { kind: "jsm", endpoint_ref: "secret:tenants/a/jsm-url", credentials_ref: "secret:tenants/a/jsm-login", options: { service_desk_id: "10", request_type_id: "25" } } }),
  );

function secrets(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    "secret:tenants/a/snow-url": base,
    "secret:tenants/a/snow-login": "sv_integration:synthetic-password",
    "secret:tenants/a/jsm-url": base,
    "secret:tenants/a/jsm-login": "bot@example.test:synthetic-api-token",
    ...overrides,
  };
  return { resolve: (_context: unknown, reference: string) => (reference in values ? Promise.resolve(values[reference] ?? "") : Promise.reject(new Error("missing"))) };
}

const snow = (config = snowConfig(), overrides: Record<string, string> = {}, timeoutMs = 2000) =>
  new ServiceNowTicketing({ secrets: secrets(overrides), ticketingFor: () => Promise.resolve(config.ticketing), timeoutMs });
const jsm = (config = jsmConfig(), overrides: Record<string, string> = {}, timeoutMs = 2000) =>
  new JsmTicketing({ secrets: secrets(overrides), ticketingFor: () => Promise.resolve(config.ticketing), timeoutMs });

describe("ServiceNow adapter (mock server)", () => {
  it("creates an incident with the report fields, urgency from the rules level, and our key as correlation_id", async () => {
    expect(await snow().create(contextA, payload, key)).toEqual({ status: "acked", reference: "INC0000001" });
    const [record] = state.snow;
    expect(record).toMatchObject({ short_description: "[S1] chemical leak at Tank farm", urgency: "1", impact: "1", correlation_id: key, correlation_display: "SentinelVoice" });
    expect(String(record?.["description"])).toContain("People involved: 2, 1 injured");
    expect(String(record?.["description"])).toContain("Reporter token: tok_EMPA0000000000000001.");
  });

  it("returns the existing incident for the same key instead of creating a second one", async () => {
    await snow().create(contextA, payload, key);
    expect(await snow().create(contextA, payload, key)).toEqual({ status: "acked", reference: "INC0000001" });
    expect(state.snow).toHaveLength(1);
  });

  it("gives one incident when the acknowledgement times out and the retry finds the record", async () => {
    state.delayNextPost = 1500;
    await expect(snow(snowConfig(), {}, 300).create(contextA, payload, key)).rejects.toBeInstanceOf(ExternalTimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await snow().create(contextA, payload, key)).toEqual({ status: "acked", reference: "INC0000001" });
    expect(state.snow).toHaveLength(1);
  });

  it.each([
    ["wrong credentials", { "secret:tenants/a/snow-login": "sv_integration:wrong" }],
    ["credentials without a user part", { "secret:tenants/a/snow-login": "no-colon" }],
    ["a non-https remote instance", { "secret:tenants/a/snow-url": "http://snow.example.test" }],
  ])("fails as ExternalFailureError with %s", async (_label, overrides) => {
    await expect(snow(snowConfig(), overrides).create(contextA, payload, key)).rejects.toBeInstanceOf(ExternalFailureError);
    expect(state.snow).toHaveLength(0);
  });

  it("refuses to run for a tenant configured for another system", async () => {
    await expect(snow(jsmConfig()).create(contextA, payload, key)).rejects.toBeInstanceOf(ExternalFailureError);
    expect(state.requests).toBe(0);
  });
});

describe("JSM adapter (mock server)", () => {
  it("creates a customer request in the configured service desk with the marker in the summary", async () => {
    expect(await jsm().create(contextA, payload, key)).toEqual({ status: "acked", reference: "HELPDESK-1" });
    const [request] = state.jsm;
    expect(request).toMatchObject({ serviceDeskId: "10", requestTypeId: "25" });
    const summary = request?.requestFieldValues.find((field) => field.fieldId === "summary")?.value;
    expect(summary).toBe(`[S1] chemical leak at Tank farm ${jsmMarker(key)}`);
  });

  it("returns the existing request for the same key, also after a lost acknowledgement", async () => {
    state.delayNextPost = 1500;
    await expect(jsm(jsmConfig(), {}, 300).create(contextA, payload, key)).rejects.toBeInstanceOf(ExternalTimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await jsm().create(contextA, payload, key)).toEqual({ status: "acked", reference: "HELPDESK-1" });
    expect(await jsm().create(contextA, payload, key)).toEqual({ status: "acked", reference: "HELPDESK-1" });
    expect(state.jsm).toHaveLength(1);
  });

  it("fails as ExternalFailureError with wrong credentials", async () => {
    await expect(jsm(jsmConfig(), { "secret:tenants/a/jsm-login": "bot@example.test:wrong" }).create(contextA, payload, key)).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("requires the service desk and request type IDs when the tenant config is loaded", () => {
    expect(() => parseTenantConfig(demoTenantConfig({ ticketing: { kind: "jsm", endpoint_ref: "secret:x", credentials_ref: "secret:y" } }))).toThrow();
  });
});

describe("ticketing router and the call", () => {
  it("routes each tenant to its configured system and reads the vendor reference back to the caller", async () => {
    const config = snowConfig();
    const ticketingFor = () => Promise.resolve(config.ticketing);
    const router = new TicketingRouter(ticketingFor, {
      webhook: { create: () => Promise.reject(new Error("not this one")) },
      servicenow: new ServiceNowTicketing({ secrets: secrets(), ticketingFor }),
      jsm: new JsmTicketing({ secrets: secrets(), ticketingFor }),
    });
    const h = createHarness({
      llm: [
        extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" }),
        extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" }),
      ],
    });
    const orchestrator = new CallOrchestrator({ ...h.deps, ticketing: router });
    for (const event of new CallScript().connected().dtmf("1").dtmf("0427").speech("bay four").speech("details").dtmf("1").build()) {
      await orchestrator.handle(contextA, config, "CALLDEMO0001", event);
    }
    expect(state.snow).toHaveLength(1);
    expect(h.said().at(-1)).toMatch(/Your reference is I N C 0 0 0 0 0 0 1\./);
  });

  it("retries a ServiceNow ticket that timed out during the call into one incident", async () => {
    const config = snowConfig();
    const h = createHarness({
      llm: [
        extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" }),
        extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" }),
      ],
    });
    const fast = snow(config, {}, 300);
    const orchestrator = new CallOrchestrator({ ...h.deps, ticketing: fast });
    state.delayNextPost = 1500;
    for (const event of new CallScript().connected().dtmf("1").dtmf("0427").speech("bay four").speech("details").dtmf("1").build()) {
      await orchestrator.handle(contextA, config, "CALLDEMO0001", event);
    }
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const worker = new TicketRetryWorker({
      tenants: () => Promise.resolve([{ context: contextA, config }]),
      tickets: h.tickets,
      ticketing: snow(config),
      idempotency: h.deps.idempotency,
      audit: h.audit,
      notifier: h.notifier,
      clock: h.clock,
      logger: h.deps.logger,
    });
    h.clock.advance(30_000);
    expect(await worker.runOnce()).toEqual({ acked: 1, retrying: 0, dead: 0 });
    expect(state.snow).toHaveLength(1);
  });
});
