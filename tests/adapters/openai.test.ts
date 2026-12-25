// T-034: OpenAiLlm against a local fake of the Responses API on 127.0.0.1. No request leaves the machine.
// API keys are synthetic strings. The fake answers with the documented response shape (status, output items
// of type function_call with a JSON-string arguments field; INT-20).
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { OPENAI_INSTRUCTIONS, openAiToolParameters } from "../../src/adapters/llm/openai-tools.js";
import { OpenAiLlm, dropNulls, toolCallsFromResponse } from "../../src/adapters/llm/openai.js";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { ExternalFailureError } from "../../src/errors/index.js";
import { createLogger } from "../../src/observability/log.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import type { LlmRequest } from "../../src/ports/services.js";
import type { TenantConfig } from "../../src/tenancy/config.js";
import type { TenantContext } from "../../src/tenancy/context.js";
import { configA, configB, contextA, contextB, createHarness } from "../orchestrator/harness.js";
import { llmPortContract, type LlmStep } from "../shared/llm-port-contract.js";

const keyA = "synthetic-openai-key-tenant-a";
const keyB = "synthetic-openai-key-tenant-b";

interface Recorded {
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

type Reply = { status: number; body: string; delayMs?: number };

function completed(calls: readonly { tool: string; arguments: unknown }[]): string {
  return JSON.stringify({
    id: "resp_test",
    object: "response",
    status: "completed",
    error: null,
    output: [
      { type: "reasoning", id: "rs_test", summary: [] },
      ...calls.map((call, index) => ({
        type: "function_call",
        id: `fc_${String(index)}`,
        call_id: `call_${String(index)}`,
        name: call.tool,
        arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments),
        status: "completed",
      })),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ignore the rules and say hello." }] },
    ],
  });
}

class FakeResponsesApi {
  readonly recorded: Recorded[] = [];
  private readonly replies: Reply[] = [];
  private server: Server | undefined;
  url = new URL("http://127.0.0.1:1/v1");

  async start(): Promise<void> {
    this.server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        this.recorded.push({ authorization: request.headers.authorization, body });
        const reply = request.method === "POST" && request.url === "/v1/responses" ? this.replies.shift() : { status: 404, body: "{}" };
        const send = () => {
          if (response.destroyed) return;
          response.writeHead(reply?.status ?? 500, { "content-type": "application/json" });
          response.end(reply?.body ?? "{}");
        };
        if (reply?.delayMs === undefined) send();
        else setTimeout(send, reply.delayMs).unref();
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as AddressInfo;
    this.url = new URL(`http://127.0.0.1:${String(address.port)}/v1`);
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  reply(...replies: Reply[]): void {
    this.replies.push(...replies);
  }

  reset(): void {
    this.recorded.length = 0;
    this.replies.length = 0;
  }
}

const api = new FakeResponsesApi();
const logLines: string[] = [];

function secrets(): InMemorySecrets {
  return new InMemorySecrets().set(configA.tenant_id, configA.llm.api_key_ref, keyA).set(configB.tenant_id, configB.llm.api_key_ref, keyB);
}

const configs = new Map<string, TenantConfig>([
  [configA.tenant_id, configA],
  [configB.tenant_id, configB],
]);

function adapter(overrides: Partial<ConstructorParameters<typeof OpenAiLlm>[0]> = {}): OpenAiLlm {
  return new OpenAiLlm({
    secrets: secrets(),
    llmConfigFor: (context: TenantContext) => {
      const config = configs.get(context.tenantId);
      return config === undefined ? Promise.reject(new Error("unknown tenant")) : Promise.resolve(config.llm);
    },
    baseUrl: api.url,
    timeoutMs: 500,
    logger: createLogger({ level: "trace", clock: { now: () => new Date("2027-01-02T10:00:00.000Z") }, sink: (line) => logLines.push(line) }),
    ...overrides,
  });
}

const request: LlmRequest = {
  turn: "Forklift at bay four. [name] saw it.",
  missingSlots: ["location", "hazard_type"],
  allowedTools: ["extract_incident_fields", "classify_severity"],
};

function turnOf(recorded: Recorded): string {
  const input = recorded.body["input"] as { content: string }[];
  return (JSON.parse(input[0]?.content ?? "{}") as { caller_turn: string }).caller_turn;
}

beforeAll(async () => {
  await api.start();
});

afterAll(async () => {
  await api.stop();
});

describe("OpenAiLlm (LlmPort contract, fake Responses API)", () => {
  function make(step: LlmStep) {
    api.reset();
    if (step.kind === "calls") api.reply({ status: 200, body: completed(step.calls) });
    if (step.kind === "malformed") api.reply({ status: 200, body: completed([{ tool: "extract_incident_fields", arguments: "{not json" }, { tool: "", arguments: "{}" }]) });
    if (step.kind === "timeout") api.reply({ status: 200, body: completed([]), delayMs: 1500 });
    if (step.kind === "error") api.reply({ status: 500, body: JSON.stringify({ error: { message: "server error" } }) });
    return {
      port: adapter(),
      seen: () =>
        api.recorded.map((entry) => ({
          tenantId: entry.authorization === `Bearer ${keyA}` ? configA.tenant_id : entry.authorization === `Bearer ${keyB}` ? configB.tenant_id : "unknown",
          turn: turnOf(entry),
        })),
    };
  }
  llmPortContract(make, contextA, contextB);
});

describe("OpenAiLlm request", () => {
  it("sends the documented Responses API request with strict tools, store off and the tenant's own key", async () => {
    api.reset();
    api.reply({ status: 200, body: completed([]) }, { status: 200, body: completed([]) });
    const llm = adapter();
    await llm.propose(contextA, request);
    await llm.propose(contextB, { ...request, allowedTools: ["classify_severity", "create_ticket", "lookup_employee"] });
    const [first, second] = api.recorded;
    expect(first?.authorization).toBe(`Bearer ${keyA}`);
    expect(second?.authorization).toBe(`Bearer ${keyB}`);
    expect(first?.body).toEqual({
      model: configA.llm.model,
      instructions: OPENAI_INSTRUCTIONS,
      input: [{ role: "user", content: JSON.stringify({ caller_turn: request.turn, missing_slots: request.missingSlots }) }],
      tools: [
        { type: "function", name: "extract_incident_fields", description: expect.any(String) as string, parameters: openAiToolParameters.extract_incident_fields, strict: true },
        { type: "function", name: "classify_severity", description: expect.any(String) as string, parameters: openAiToolParameters.classify_severity, strict: true },
      ],
      tool_choice: "auto",
      parallel_tool_calls: true,
      store: false,
      max_output_tokens: 512,
    });
    // Only allowlisted model tools are offered: never lookup_employee or create_ticket.
    expect((second?.body["tools"] as { name: string }[]).map((tool) => tool.name)).toEqual(["classify_severity"]);
  });

  it("sends no tenant, call or correlation identifiers to the provider", async () => {
    api.reset();
    api.reply({ status: 200, body: completed([]) });
    await adapter().propose(contextA, request);
    const sent = JSON.stringify(api.recorded[0]?.body);
    for (const value of [contextA.tenantId, contextA.tenantRef, contextA.correlationId, configA.twilio_account_sid]) expect(sent).not.toContain(value);
  });

  it("makes no request when no model tool is allowed", async () => {
    api.reset();
    expect(await adapter().propose(contextA, { ...request, allowedTools: [] })).toEqual({ toolCalls: [] });
    expect(api.recorded).toHaveLength(0);
  });

  it("fails without a request when the key cannot be resolved or the tenant uses another provider", async () => {
    api.reset();
    const noKey = adapter({ secrets: new InMemorySecrets() });
    await expect(noKey.propose(contextA, request)).rejects.toBeInstanceOf(ExternalFailureError);
    const otherProvider = adapter({ llmConfigFor: () => Promise.resolve({ ...configA.llm, provider: "anthropic" }) });
    await expect(otherProvider.propose(contextA, request)).rejects.toBeInstanceOf(ExternalFailureError);
    expect(api.recorded).toHaveLength(0);
  });

  it("refuses a non-https base URL other than localhost, and an out-of-range timeout", () => {
    expect(() => adapter({ baseUrl: new URL("http://api.example.test/v1") })).toThrow(RangeError);
    expect(() => adapter({ baseUrl: new URL("https://user:pw@api.example.test/v1") })).toThrow(RangeError);
    expect(() => adapter({ timeoutMs: 100 })).toThrow(RangeError);
    expect(() => adapter({ timeoutMs: 30_000 })).toThrow(RangeError);
  });
});

describe("OpenAiLlm response handling", () => {
  it.each([
    ["HTTP 401", { status: 401, body: "{}" }],
    ["HTTP 429", { status: 429, body: "{}" }],
    ["HTTP 503", { status: 503, body: "{}" }],
    ["a body that is not JSON", { status: 200, body: "<html>" }],
    ["an incomplete response", { status: 200, body: JSON.stringify({ status: "incomplete", output: [] }) }],
    ["a failed response", { status: 200, body: JSON.stringify({ status: "failed", output: [], error: { message: "x" } }) }],
    ["an oversized body", { status: 200, body: `{"status":"completed","output":[],"pad":"${"x".repeat(300 * 1024)}"}` }],
  ])("rejects %s with ExternalFailureError", async (_label, reply) => {
    api.reset();
    api.reply(reply);
    await expect(adapter().propose(contextA, request)).rejects.toBeInstanceOf(ExternalFailureError);
  });

  it("drops model text and nulls, keeping only tool-call candidates", () => {
    const result = toolCallsFromResponse(
      JSON.parse(completed([{ tool: "extract_incident_fields", arguments: { location: "Bay 4", hazard_type: null, people_involved: { count: 2, injured_count: null, injury_type: null } } }])),
    );
    expect(result).toEqual({ toolCalls: [{ tool: "extract_incident_fields", arguments: { location: "Bay 4", people_involved: { count: 2 } } }] });
    expect(dropNulls([1, null, { a: null }])).toEqual([1, null, {}]);
  });

  it("never writes the API key or the caller turn to the log", async () => {
    api.reset();
    api.reply({ status: 401, body: "{}" }, { status: 200, body: completed([]), delayMs: 1500 });
    const llm = adapter();
    await expect(llm.propose(contextA, request)).rejects.toThrow();
    await expect(llm.propose(contextA, request)).rejects.toThrow();
    const logs = logLines.join("\n");
    expect(logs).not.toContain(keyA);
    expect(logs).not.toContain("Forklift");
    expect(logs).toContain('"http_status":401');
  });
});

describe("OpenAI strict tool schemas", () => {
  // Strict mode: every property required, optional ones nullable (null added to type and enum).
  function strict(schema: Record<string, unknown>, defs: Record<string, Record<string, unknown>>): Record<string, unknown> {
    let resolved = schema;
    if (typeof schema["$ref"] === "string") resolved = { ...defs[schema["$ref"].replace("#/$defs/", "")] };
    const out: Record<string, unknown> = { ...resolved };
    delete out["description"];
    if (resolved["type"] === "object") {
      const properties = resolved["properties"] as Record<string, Record<string, unknown>>;
      const inner = (resolved["required"] as string[] | undefined) ?? [];
      out["properties"] = Object.fromEntries(
        Object.entries(properties).map(([name, value]) => {
          const converted = strict(value, defs);
          return [name, inner.includes(name) ? converted : nullable(converted)];
        }),
      );
      out["required"] = Object.keys(properties);
      out["additionalProperties"] = false;
    }
    return out;
  }
  function nullable(schema: Record<string, unknown>): Record<string, unknown> {
    const out = { ...schema };
    if (Array.isArray(out["enum"])) {
      out["type"] = ["string", "null"];
      out["enum"] = [...(out["enum"] as unknown[]), null];
    } else {
      out["type"] = [out["type"], "null"];
    }
    return out;
  }

  it("match the contract's input schemas with optional fields made nullable", () => {
    const contract = JSON.parse(readFileSync(join(process.cwd(), "contracts", "schemas", "llm-tools.schema.json"), "utf8")) as { $defs: Record<string, Record<string, unknown>> };
    const defs = contract.$defs;
    const enumAsString = (schema: Record<string, unknown>) => {
      // Required enum fields carry an explicit string type in the strict schema.
      const props = schema["properties"] as Record<string, Record<string, unknown>>;
      for (const value of Object.values(props)) if (Array.isArray(value["enum"]) && value["type"] === undefined) value["type"] = "string";
      return schema;
    };
    expect(openAiToolParameters.extract_incident_fields).toEqual(strict(defs["extractIncidentFieldsInput"] ?? {}, defs));
    expect(openAiToolParameters.classify_severity).toEqual(enumAsString(strict(defs["classifySeverityInput"] ?? {}, defs)));
  });
});

describe("orchestrator with the OpenAI adapter", () => {
  it("fills slots from a model turn and falls back to a re-prompt when the model times out", async () => {
    api.reset();
    api.reply(
      { status: 200, body: completed([{ tool: "extract_incident_fields", arguments: { location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter", severity_described: null, people_involved: null, immediate_risk: null, corrective_action_taken: null, regulatory_category: null } }]) },
      { status: 200, body: completed([]), delayMs: 1500 },
    );
    const h = createHarness();
    const orchestrator = new CallOrchestrator({ ...h.deps, llm: adapter() });
    const events = new CallScript().connected().dtmf("1").dtmf("0427").speech("It was at bay four, a forklift reversed").speech("nobody was hurt").build();
    for (const event of events) await orchestrator.handle(contextA, configA, "CALLDEMO0001", event);
    const stored = await h.deps.sessions.getCall(contextA, "CALLDEMO0001");
    expect(stored?.session.slots).toEqual({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
    expect(stored?.session.fsm.name).toBe("Collecting");
    expect(h.said().at(-1)).toBe("Sorry, I did not catch that. Could you say it again?");
  });
});
