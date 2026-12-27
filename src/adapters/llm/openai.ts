// OpenAI adapter for LlmPort (T-034; requirements 5; D-08 OpenAI first; INT-20).
// Contract from the official docs, read 2026-12-26:
// - https://developers.openai.com/api/reference/resources/responses/methods/create : POST /v1/responses,
//   "Authorization: Bearer <key>", body fields model, instructions, input, tools, tool_choice,
//   parallel_tool_calls, store (default true: responses kept at least 30 days), max_output_tokens.
//   Response: status ("completed" when done) and output items; a tool call is an item of type
//   "function_call" with name and arguments (a JSON string).
// - https://developers.openai.com/api/docs/guides/function-calling : function tools with strict mode.
//
// Rules here:
// - The tenant's API key is resolved per request from its "secret:" reference (SecretsPort) and is never
//   logged, stored or put in an error.
// - Only the redacted caller turn and the names of missing slots are sent. No tenant, call or employee
//   identifiers. store is false.
// - Only tools on the request's allowlist are offered, with strict schemas (openai-tools.ts).
// - Every failure becomes ExternalTimeoutError or ExternalFailureError("llm"). The orchestrator treats it as
//   a low-confidence turn; there is no retry inside the call, to keep turn latency bounded.
// - The output is untrusted: it is returned as raw { tool, arguments } candidates for interpretToolCalls,
//   which validates them. Model text is dropped (it is never spoken).
import { ExternalFailureError, ExternalTimeoutError } from "../../errors/index.js";
import { errorFields, type Logger } from "../../observability/log.js";
import { modelTools, type ModelTool } from "../../orchestrator/tools.js";
import type { LlmPort, LlmRequest, LlmResponse } from "../../ports/services.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";
import { flowAllowed, llmEndpointFor, OPENAI_GLOBAL_BASE_URL, OPENROUTER_GLOBAL_BASE_URL, type ResidencySettings } from "../../tenancy/region.js";
import { OPENAI_INSTRUCTIONS, openAiToolDescriptions, openAiToolParameters } from "./openai-tools.js";

export const OPENAI_DEFAULT_BASE_URL = OPENAI_GLOBAL_BASE_URL;
/** OpenRouter's OpenAI-compatible Responses API (decision 0005, INT-32). */
export const OPENROUTER_BASE_URL = OPENROUTER_GLOBAL_BASE_URL;
export const OPENAI_TIMEOUT_MS = { min: 500, max: 20_000, default: 4_000 } as const;
/** Responses larger than this are refused without parsing. */
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_OUTPUT_TOKENS = 512;

export interface OpenAiAdapterOptions {
  readonly secrets: SecretsPort;
  /** The tenant's LLM settings (tenant config `llm`). Comes from the verified tenant, never from the request. */
  readonly llmConfigFor: (context: TenantContext) => Promise<TenantConfig["llm"]>;
  /** Overrides the base URL for every provider. https only; http is accepted for 127.0.0.1 and localhost so tests can use a local fake. */
  readonly baseUrl?: URL;
  /**
   * The tenant's region and cross-region opt-in (T-046). When given, a request whose endpoint region is not
   * allowed for the tenant is refused before anything is sent. The region is that of the configured endpoint,
   * also when baseUrl overrides it for tests.
   */
  readonly residencyFor?: (context: TenantContext) => Promise<ResidencySettings>;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

function isLocalHost(url: URL): boolean {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Removes null values (strict mode's "not stated"), recursively in objects. Other values pass unchanged. */
export function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (inner === null) continue;
    out[key] = dropNulls(inner);
  }
  return out;
}

/** Turns a Responses API body into tool-call candidates. Throws ExternalFailureError if it is not a completed response. */
export function toolCallsFromResponse(body: unknown): LlmResponse {
  if (!isRecord(body) || body["status"] !== "completed" || !Array.isArray(body["output"])) throw new ExternalFailureError("llm");
  const toolCalls: unknown[] = [];
  for (const item of body["output"]) {
    if (!isRecord(item) || item["type"] !== "function_call") continue;
    const name = item["name"];
    const raw = item["arguments"];
    let args: unknown = null;
    if (typeof raw === "string") {
      try {
        args = dropNulls(JSON.parse(raw));
      } catch {
        args = null;
      }
    }
    // Shape expected by interpretToolCalls; a bad name or arguments is rejected and counted there.
    toolCalls.push({ tool: typeof name === "string" ? name : "", arguments: args });
  }
  return { toolCalls };
}

function responsesUrl(url: URL): URL {
  return new URL(`${url.pathname.replace(/\/+$/, "")}/responses`, url);
}

export class OpenAiLlm implements LlmPort {
  private readonly override: URL | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAiAdapterOptions) {
    const base = options.baseUrl;
    if (base !== undefined && (!(base.protocol === "https:" || (base.protocol === "http:" && isLocalHost(base))) || base.username !== "" || base.password !== "" || base.search !== "")) {
      throw new RangeError("baseUrl must be https (http only for localhost) without credentials or query");
    }
    this.override = base === undefined ? undefined : responsesUrl(base);
    const timeoutMs = options.timeoutMs ?? OPENAI_TIMEOUT_MS.default;
    if (!Number.isInteger(timeoutMs) || timeoutMs < OPENAI_TIMEOUT_MS.min || timeoutMs > OPENAI_TIMEOUT_MS.max) {
      throw new RangeError(`timeoutMs must be a whole number from ${String(OPENAI_TIMEOUT_MS.min)} to ${String(OPENAI_TIMEOUT_MS.max)}`);
    }
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async propose(context: TenantContext, request: LlmRequest): Promise<LlmResponse> {
    const tools = modelTools.filter((tool) => request.allowedTools.includes(tool));
    if (tools.length === 0) return { toolCalls: [] };
    const llm = await this.options.llmConfigFor(context);
    if (llm.provider !== "openai" && llm.provider !== "openrouter") throw new ExternalFailureError("llm");
    const target = llmEndpointFor(llm, context.region);
    if (this.options.residencyFor !== undefined) {
      const residency = await this.options.residencyFor(context);
      if (!flowAllowed(residency, { kind: "llm", region: target.region })) {
        this.options.logger?.warn("llm.residency_blocked", { tenant_ref: context.tenantRef, reason_code: "residency_blocked" });
        throw new ExternalFailureError("llm");
      }
    }
    const endpoint = this.override ?? responsesUrl(new URL(target.baseUrl));
    let apiKey: string;
    try {
      apiKey = await this.options.secrets.resolve(context, llm.api_key_ref);
    } catch (error) {
      throw new ExternalFailureError("llm", { cause: error });
    }
    const body = JSON.stringify({
      model: llm.model,
      instructions: OPENAI_INSTRUCTIONS,
      input: [{ role: "user", content: JSON.stringify({ caller_turn: request.turn, missing_slots: request.missingSlots }) }],
      tools: tools.map((name: ModelTool) => ({
        type: "function",
        name,
        description: openAiToolDescriptions[name],
        parameters: openAiToolParameters[name],
        strict: true,
      })),
      tool_choice: "auto",
      parallel_tool_calls: true,
      store: false,
      max_output_tokens: MAX_OUTPUT_TOKENS,
    });
    const log = this.options.logger?.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef, dependency: "llm" } });
    const started = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > MAX_RESPONSE_BYTES) throw new ExternalFailureError("llm");
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        log?.warn("llm.timeout", { timeout_ms: this.timeoutMs });
        throw new ExternalTimeoutError("llm", this.timeoutMs);
      }
      log?.warn("llm.request_failed", errorFields(error));
      throw error instanceof ExternalFailureError ? error : new ExternalFailureError("llm", { cause: error });
    }
    const durationMs = Date.now() - started;
    if (!response.ok) {
      log?.warn("llm.http_error", { http_status: response.status, duration_ms: durationMs });
      throw new ExternalFailureError("llm");
    }
    if (text.length > MAX_RESPONSE_BYTES) throw new ExternalFailureError("llm");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      log?.warn("llm.bad_body", { http_status: response.status });
      throw new ExternalFailureError("llm");
    }
    const result = toolCallsFromResponse(parsed);
    log?.debug("llm.response", { http_status: response.status, duration_ms: durationMs, count: result.toolCalls.length });
    return result;
  }
}
