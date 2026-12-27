// M2 runnable-service adapters, offline: environment secrets, webhook ticketing against the local ticket
// receiver (both ends of SentinelVoice's ticket webhook protocol), OpenRouter endpoint selection, and the
// demo tenant builder. All values are synthetic.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { envNameFor, EnvSecrets } from "../../src/adapters/secrets/env.js";
import { OpenAiLlm } from "../../src/adapters/llm/openai.js";
import { WebhookTicketing, ticketSignature } from "../../src/adapters/ticketing/webhook.js";
import { ConfigError, ExternalFailureError } from "../../src/errors/index.js";
import { DEMO_TENANT_ID, buildDemoTenant } from "../../src/server/demo-tenant.js";
import { createTicketReceiver, listen } from "../../scripts/dev/ticket-receiver.js";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import { configA, contextA, contextB, createHarness, extract } from "../orchestrator/harness.js";

const ticketKey = "synthetic-ticket-key-0123456789";

describe("EnvSecrets", () => {
  const environment = {
    [envNameFor("tenants/a/llm")]: "synthetic-llm-key",
    [envNameFor("tenants/b/llm")]: "other-tenant-key",
    [envNameFor("tenants/a/empty")]: "  ",
  };
  const secrets = new EnvSecrets(
    environment,
    new Map([
      [contextA.tenantId, "tenants/"],
      [contextB.tenantId, "other/"],
    ]),
  );

  it("maps a reference to its variable name", () => {
    expect(envNameFor("demo/twilio-auth-token")).toBe("SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN");
  });

  it("resolves a tenant's own secret", async () => {
    expect(await secrets.resolve(contextA, "secret:tenants/a/llm")).toBe("synthetic-llm-key");
  });

  it("refuses paths outside the tenant's prefix, traversal, empty values and malformed references", async () => {
    for (const reference of ["secret:tenants/b/llm", "secret:other/../tenants/a/llm", "secret:tenants/a/empty", "secret:tenants/a/missing", "tenants/a/llm"]) {
      const context = reference === "secret:tenants/b/llm" || reference.startsWith("secret:other") ? contextB : contextA;
      await expect(secrets.resolve(context, reference)).rejects.toBeInstanceOf(ExternalFailureError);
    }
    // Tenant B cannot read tenant A's value even though the variable exists.
    await expect(secrets.resolve(contextB, "secret:tenants/a/llm")).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("never puts the reference or value in the error", async () => {
    const error: unknown = await secrets.resolve(contextB, "secret:tenants/a/llm").catch((caught: unknown) => caught);
    expect(String(error)).not.toMatch(/tenants|synthetic-llm-key/);
  });
});

describe("webhook ticketing with the local receiver", () => {
  const printed: string[] = [];
  const receiver = createTicketReceiver(ticketKey, process.cwd(), (line) => printed.push(line));
  let server: Server;
  let url = "";

  beforeAll(async () => {
    server = await listen(receiver, 0);
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/tickets`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function ticketing(overrides: { url?: string; key?: string } = {}) {
    const values = new Map([
      [configA.ticketing.endpoint_ref, overrides.url ?? url],
      [configA.ticketing.credentials_ref, overrides.key ?? ticketKey],
    ]);
    return new WebhookTicketing({
      secrets: { resolve: (_context, reference) => (values.has(reference) ? Promise.resolve(values.get(reference) ?? "") : Promise.reject(new Error("missing"))) },
      ticketingFor: () => Promise.resolve(configA.ticketing),
      timeoutMs: 2000,
    });
  }

  it("delivers a call's ticket end to end and reads the reference back to the caller", async () => {
    const h = createHarness({
      llm: [
        extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" }),
        extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" }),
      ],
    });
    const orchestrator = new CallOrchestrator({ ...h.deps, ticketing: ticketing() });
    const events = new CallScript().connected().dtmf("1").dtmf("0427").speech("bay four forklift").speech("nobody hurt, spotter assigned").dtmf("1").build();
    for (const event of events) await orchestrator.handle(contextA, configA, "CALLDEMO0001", event);
    expect((await h.deps.sessions.getCall(contextA, "CALLDEMO0001"))?.session.fsm.name).toBe("Completed");
    expect(receiver.tickets.size).toBe(1);
    expect(h.said().at(-1)).toMatch(/^Your report has been recorded\. Your reference is S V - 0 0 0 1\./);
    expect(printed.at(-1)).toMatch(/^ticket SV-0001 severity=S4 escalated=false report=/);
    expect(printed.join("\n")).not.toMatch(/forklift|Bay 4/);
  });

  it("returns the same reference for a repeated idempotency key", async () => {
    const [first] = [...receiver.tickets.values()];
    const body = first?.body ?? {};
    const again = await ticketing().create(contextA, body, String(body["idempotency_key"]));
    expect(again).toEqual({ status: "acked", reference: first?.reference });
    expect(receiver.tickets.size).toBe(1);
  });

  it("is refused by the receiver with a wrong key, and fails as ExternalFailureError", async () => {
    const [first] = [...receiver.tickets.values()];
    await expect(ticketing({ key: "wrong-key-0123456789abc" }).create(contextA, first?.body ?? {}, "k")).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("refuses non-https endpoints other than localhost, and a body that breaks the contract", async () => {
    await expect(ticketing({ url: "http://tickets.example.test/x" }).create(contextA, {}, "k")).rejects.toBeInstanceOf(ExternalFailureError);
    await expect(ticketing().create(contextA, { not: "a ticket" }, "k")).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("signs the exact body", () => {
    expect(ticketSignature("k", "{}")).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(receiver.handle({ method: "POST", path: "/tickets", headers: { "x-sentinel-signature": ticketSignature(ticketKey, "{}") }, body: "{} " }).status).toBe(401);
  });
});

describe("OpenRouter provider", () => {
  it("sends a tenant with provider openrouter to the OpenRouter Responses endpoint", async () => {
    const seen: string[] = [];
    const llm = new OpenAiLlm({
      secrets: { resolve: () => Promise.resolve("synthetic-openrouter-key") },
      llmConfigFor: () => Promise.resolve({ ...configA.llm, provider: "openrouter", model: "openai/gpt-4o-mini" }),
      fetch: (input) => {
        seen.push(String(input));
        return Promise.resolve(new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 }));
      },
    });
    await llm.propose(contextA, { turn: "x", missingSlots: [], allowedTools: ["extract_incident_fields"] });
    expect(seen).toEqual(["https://openrouter.ai/api/v1/responses"]);
  });
});

describe("demo tenant", () => {
  const environment = {
    SENTINEL_DEMO_ACCOUNT_SID: `AC${"0".repeat(31)}7`,
    SENTINEL_DEMO_PHONE_NUMBER: "+15005550110",
    SENTINEL_DEMO_ON_CALL_NUMBER: "+15005550111",
    SENTINEL_DEMO_EMPLOYEE_ID: "2468",
    SENTINEL_DEMO_LLM_MODEL: "openai/gpt-4o-mini",
    SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY: "synthetic-employee-id-key",
  };

  it("builds a valid OpenRouter tenant with secret references only", () => {
    const tenant = buildDemoTenant(environment);
    expect(tenant.config.tenant_id).toBe(DEMO_TENANT_ID);
    expect(tenant.config.llm).toEqual({ provider: "openrouter", model: "openai/gpt-4o-mini", api_key_ref: "secret:demo/llm", regional_endpoint: false });
    // OpenRouter states no processing region, so the demo tenant opts in to cross-region flows (decision 0009).
    expect(tenant.config.cross_region_opt_in).toBe(true);
    expect(JSON.stringify(tenant.config)).not.toContain("synthetic-employee-id-key");
    expect(JSON.stringify(tenant.config)).not.toContain("2468");
    expect(tenant.employeeIdHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("names every missing or invalid variable without echoing values", () => {
    let error: unknown;
    try {
      buildDemoTenant({ ...environment, SENTINEL_DEMO_EMPLOYEE_ID: "12", SENTINEL_DEMO_PHONE_NUMBER: "" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).issues.map((issue) => issue.path)).toEqual(["SENTINEL_DEMO_PHONE_NUMBER", "SENTINEL_DEMO_EMPLOYEE_ID"]);
    expect(JSON.stringify((error as ConfigError).issues)).not.toContain("12");
  });
});
