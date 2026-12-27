// T-049: Anthropic Messages API and Gemini Interactions API adapters against a fake fetch (MOCKED: no
// provider is called). Pins the request fields from the docs (INT-39), the parsing of tool calls, the refusal
// of unusable responses, error mapping, residency and the router.
import { describe, expect, it } from "vitest";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { ANTHROPIC_VERSION, AnthropicLlm, toolCallsFromMessage } from "../../src/adapters/llm/anthropic.js";
import { GeminiLlm, toolCallsFromInteraction } from "../../src/adapters/llm/gemini.js";
import type { LlmHttpOptions } from "../../src/adapters/llm/http.js";
import { openAiToolParameters } from "../../src/adapters/llm/openai-tools.js";
import { LlmRouter } from "../../src/adapters/llm/router.js";
import { ExternalFailureError, ExternalTimeoutError } from "../../src/errors/index.js";
import { createLogger } from "../../src/observability/log.js";
import type { LlmPort, LlmRequest } from "../../src/ports/services.js";
import { parseTenantConfig, type TenantConfig } from "../../src/tenancy/config.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { contextA } from "../orchestrator/harness.js";

const apiKey = "synthetic-provider-key-9d1c";
const anthropicTenant = parseTenantConfig(demoTenantConfig({ llm: { provider: "anthropic", model: "claude-sonnet-4-6", api_key_ref: "secret:tenants/a/llm" } }));
const geminiTenant = parseTenantConfig(demoTenantConfig({ llm: { provider: "gemini", model: "gemini-3.5-flash-lite", api_key_ref: "secret:tenants/a/llm" } }));
const request: LlmRequest = { turn: "There is an oil spill at bay 4", missingSlots: ["location"], allowedTools: ["extract_incident_fields"] };

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
function fakeFetch(answer: () => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const impl: typeof fetch = async (input, init) => {
    sent.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return await answer();
  };
  return { sent, impl };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function options(tenant: TenantConfig, fetchImpl: typeof fetch, lines: string[] = []): LlmHttpOptions {
  return {
    secrets: new InMemorySecrets().set(contextA.tenantId, "secret:tenants/a/llm", apiKey),
    llmConfigFor: () => Promise.resolve(tenant.llm),
    fetch: fetchImpl,
    logger: createLogger({ level: "trace", clock: new FakeClock(), sink: (line) => lines.push(line) }),
  };
}

const anthropicToolUse = {
  type: "message",
  role: "assistant",
  stop_reason: "tool_use",
  content: [
    { type: "text", text: "Noting the details." },
    { type: "tool_use", id: "toolu_01", name: "extract_incident_fields", input: { location: "bay 4", hazard_type: "spill", severity_described: null, people_involved: null } },
  ],
};
const geminiToolCall = {
  id: "v1_synthetic",
  object: "interaction",
  status: "requires_action",
  steps: [{ type: "function_call", id: "gth1", name: "extract_incident_fields", arguments: { location: "bay 4", hazard_type: null } }],
};

describe("AnthropicLlm (mocked fetch)", () => {
  it("posts the documented request and returns tool calls with nulls removed", async () => {
    const f = fakeFetch(() => json(anthropicToolUse));
    const result = await new AnthropicLlm(options(anthropicTenant, f.impl)).propose(contextA, request);
    expect(result.toolCalls).toEqual([{ tool: "extract_incident_fields", arguments: { location: "bay 4", hazard_type: "spill" } }]);
    const sent = f.sent[0];
    expect(sent?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent?.headers).toEqual({ "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION });
    expect(sent?.body).toMatchObject({ model: "claude-sonnet-4-6", max_tokens: 512, tool_choice: { type: "auto" } });
    expect(sent?.body["messages"]).toEqual([{ role: "user", content: JSON.stringify({ caller_turn: request.turn, missing_slots: ["location"] }) }]);
    expect(sent?.body["tools"]).toEqual([{ name: "extract_incident_fields", description: expect.any(String) as unknown, input_schema: openAiToolParameters.extract_incident_fields }]);
    expect(typeof sent?.body["system"]).toBe("string");
  });

  it.each(["schema_enforcement_failed", "refusal", "max_tokens", "pause_turn", "model_context_window_exceeded"])("refuses a response that stopped with %s", (stop) => {
    expect(() => toolCallsFromMessage({ ...anthropicToolUse, stop_reason: stop })).toThrow(ExternalFailureError);
  });

  it("accepts end_turn without tool calls, and refuses a body that is not a message", () => {
    expect(toolCallsFromMessage({ type: "message", stop_reason: "end_turn", content: [{ type: "text", text: "Hello" }] })).toEqual({ toolCalls: [] });
    expect(() => toolCallsFromMessage({ type: "error", error: { type: "overloaded_error" } })).toThrow(ExternalFailureError);
  });
});

describe("GeminiLlm (mocked fetch)", () => {
  it("posts the documented request with store false and returns function calls with nulls removed", async () => {
    const f = fakeFetch(() => json(geminiToolCall));
    const result = await new GeminiLlm(options(geminiTenant, f.impl)).propose(contextA, request);
    expect(result.toolCalls).toEqual([{ tool: "extract_incident_fields", arguments: { location: "bay 4" } }]);
    const sent = f.sent[0];
    expect(sent?.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(sent?.headers).toEqual({ "content-type": "application/json", "x-goog-api-key": apiKey });
    expect(sent?.body).toMatchObject({ model: "gemini-3.5-flash-lite", store: false, generation_config: { tool_choice: "auto", max_output_tokens: 512 } });
    expect(sent?.body["input"]).toBe(JSON.stringify({ caller_turn: request.turn, missing_slots: ["location"] }));
    expect(sent?.body["tools"]).toEqual([{ type: "function", name: "extract_incident_fields", description: expect.any(String) as unknown, parameters: openAiToolParameters.extract_incident_fields }]);
    expect(typeof sent?.body["system_instruction"]).toBe("string");
  });

  it.each(["failed", "incomplete", "cancelled", "in_progress", "requires_continuation"])("refuses an interaction with status %s", (status) => {
    expect(() => toolCallsFromInteraction({ ...geminiToolCall, status })).toThrow(ExternalFailureError);
  });

  it("accepts a completed interaction without calls", () => {
    expect(toolCallsFromInteraction({ status: "completed", steps: [{ type: "model_output", content: [] }] })).toEqual({ toolCalls: [] });
  });
});

describe("shared behavior of both adapters", () => {
  const adapters: [string, (o: LlmHttpOptions) => LlmPort, TenantConfig, unknown][] = [
    ["anthropic", (o) => new AnthropicLlm(o), anthropicTenant, anthropicToolUse],
    ["gemini", (o) => new GeminiLlm(o), geminiTenant, geminiToolCall],
  ];
  it.each(adapters)("%s: maps HTTP errors, bad bodies and timeouts, and keeps the key and caller text out of logs", async (_name, make, tenant) => {
    const lines: string[] = [];
    await expect(make(options(tenant, fakeFetch(() => json({ error: "x" }, 529)).impl, lines)).propose(contextA, request)).rejects.toBeInstanceOf(ExternalFailureError);
    await expect(make(options(tenant, fakeFetch(() => new Response("not json")).impl, lines)).propose(contextA, request)).rejects.toBeInstanceOf(ExternalFailureError);
    const timeout = fakeFetch(() => Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })));
    await expect(make(options(tenant, timeout.impl, lines)).propose(contextA, request)).rejects.toBeInstanceOf(ExternalTimeoutError);
    const logs = lines.join("\n");
    expect(logs).toContain("llm.http_error");
    expect(logs).not.toContain(apiKey);
    expect(logs).not.toContain("oil spill");
  });

  it.each(adapters)("%s: sends nothing when no tool is allowed, for another provider's config, or when residency denies it", async (_name, make, tenant, answer) => {
    const f = fakeFetch(() => json(answer));
    expect(await make(options(tenant, f.impl)).propose(contextA, { ...request, allowedTools: [] })).toEqual({ toolCalls: [] });
    const other = tenant.llm.provider === "anthropic" ? geminiTenant : anthropicTenant;
    await expect(make(options(other, f.impl)).propose(contextA, request)).rejects.toBeInstanceOf(ExternalFailureError);
    // Neither endpoint states a processing region (INT-39), so it is cross-region without the tenant's opt-in.
    await expect(make({ ...options(tenant, f.impl), residencyFor: () => Promise.resolve({ region: "US", cross_region_opt_in: false }) }).propose(contextA, request)).rejects.toBeInstanceOf(
      ExternalFailureError,
    );
    expect(f.sent).toEqual([]);
    await make({ ...options(tenant, f.impl), residencyFor: () => Promise.resolve({ region: "US", cross_region_opt_in: true }) }).propose(contextA, request);
    expect(f.sent).toHaveLength(1);
  });

  it.each(adapters)("%s: refuses a non-https endpoint override", (_name, make, tenant) => {
    expect(() => make({ ...options(tenant, fakeFetch(() => json({})).impl), endpoint: new URL("http://example.invalid/v1") })).toThrow(RangeError);
  });
});

describe("LlmRouter", () => {
  it("sends each tenant's request to the adapter for its configured provider", async () => {
    const used: string[] = [];
    const port = (name: string): LlmPort => ({
      propose: () => {
        used.push(name);
        return Promise.resolve({ toolCalls: [] });
      },
    });
    let tenant = anthropicTenant;
    const router = new LlmRouter(() => Promise.resolve(tenant.llm), { openai: port("openai"), openrouter: port("openrouter"), anthropic: port("anthropic"), gemini: port("gemini") });
    await router.propose(contextA, request);
    tenant = geminiTenant;
    await router.propose(contextA, request);
    expect(used).toEqual(["anthropic", "gemini"]);
  });
});
