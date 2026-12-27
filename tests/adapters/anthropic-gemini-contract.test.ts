// T-049 acceptance ("same contract tests as T-034"; M3 gate finding G-1): the Anthropic and Gemini adapters
// held to the shared LlmPort contract (tests/shared/llm-port-contract.ts) against a fake fetch that answers
// with each API's documented response shape (INT-39). MOCKED: no request leaves the machine. API keys are
// synthetic; each tenant has its own key, so the fake can tell which tenant a request was sent for.
import { describe } from "vitest";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { AnthropicLlm } from "../../src/adapters/llm/anthropic.js";
import { GeminiLlm } from "../../src/adapters/llm/gemini.js";
import type { LlmHttpOptions } from "../../src/adapters/llm/http.js";
import type { LlmPort } from "../../src/ports/services.js";
import type { TenantConfig } from "../../src/tenancy/config.js";
import type { TenantContext } from "../../src/tenancy/context.js";
import { configA, configB, contextA, contextB } from "../orchestrator/harness.js";
import { llmPortContract, type LlmStep } from "../shared/llm-port-contract.js";

const keys: Readonly<Record<string, string>> = { [configA.tenant_id]: "synthetic-key-tenant-a", [configB.tenant_id]: "synthetic-key-tenant-b" };

interface Flavor {
  readonly provider: "anthropic" | "gemini";
  readonly make: (options: LlmHttpOptions) => LlmPort;
  readonly keyHeader: string;
  /** The caller turn from a request body. */
  readonly turnOf: (body: Record<string, unknown>) => string;
  readonly reply: (step: LlmStep) => unknown;
}

const anthropic: Flavor = {
  provider: "anthropic",
  make: (options) => new AnthropicLlm({ ...options, timeoutMs: 500 }),
  keyHeader: "x-api-key",
  turnOf: (body) => (JSON.parse((body["messages"] as { content: string }[])[0]?.content ?? "{}") as { caller_turn: string }).caller_turn,
  reply: (step) => ({
    type: "message",
    role: "assistant",
    stop_reason: "tool_use",
    content:
      step.kind === "calls"
        ? step.calls.map((call, index) => ({ type: "tool_use", id: `toolu_${String(index)}`, name: call.tool, input: call.arguments }))
        : [
            { type: "tool_use", id: "toolu_bad1", name: "extract_incident_fields", input: "not an object" },
            { type: "tool_use", id: "toolu_bad2", name: "", input: {} },
          ],
  }),
};

const gemini: Flavor = {
  provider: "gemini",
  make: (options) => new GeminiLlm({ ...options, timeoutMs: 500 }),
  keyHeader: "x-goog-api-key",
  turnOf: (body) => (JSON.parse(String(body["input"])) as { caller_turn: string }).caller_turn,
  reply: (step) => ({
    object: "interaction",
    status: step.kind === "calls" && step.calls.length === 0 ? "completed" : "requires_action",
    steps:
      step.kind === "calls"
        ? step.calls.map((call, index) => ({ type: "function_call", id: `fc_${String(index)}`, name: call.tool, arguments: call.arguments }))
        : [
            { type: "function_call", id: "fc_bad1", name: "extract_incident_fields", arguments: "{not json" },
            { type: "function_call", id: "fc_bad2", name: "", arguments: {} },
          ],
  }),
};

function withProvider(config: TenantConfig, provider: "anthropic" | "gemini"): TenantConfig["llm"] {
  return { ...config.llm, provider, model: provider === "anthropic" ? "claude-sonnet-4-6" : "gemini-3.5-flash-lite" };
}

for (const flavor of [anthropic, gemini]) {
  describe(`${flavor.provider} adapter (LlmPort contract, fake API)`, () => {
    function make(step: LlmStep) {
      const seen: { tenantId: string; turn: string }[] = [];
      const fakeFetch: typeof fetch = (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const tenantId = Object.entries(keys).find(([, key]) => key === headers[flavor.keyHeader])?.[0] ?? "unknown";
        seen.push({ tenantId, turn: flavor.turnOf(body) });
        if (step.kind === "timeout") {
          // Never answers; the adapter's own timeout aborts the request.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"));
            });
          });
        }
        if (step.kind === "error") return Promise.resolve(new Response(JSON.stringify({ error: { message: "server error" } }), { status: 500 }));
        return Promise.resolve(new Response(JSON.stringify(flavor.reply(step)), { status: 200 }));
      };
      const secrets = new InMemorySecrets()
        .set(configA.tenant_id, configA.llm.api_key_ref, keys[configA.tenant_id] ?? "")
        .set(configB.tenant_id, configB.llm.api_key_ref, keys[configB.tenant_id] ?? "");
      const llmConfigFor = (context: TenantContext) => Promise.resolve(withProvider(context.tenantId === configA.tenant_id ? configA : configB, flavor.provider));
      return { port: flavor.make({ secrets, llmConfigFor, fetch: fakeFetch }), seen: () => seen };
    }
    llmPortContract(make, contextA, contextB);
  });
}
