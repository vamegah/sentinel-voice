// Anthropic Messages API adapter for LlmPort (T-049; D-08; INT-39). Contract from the Claude API docs, read
// 2026-12-26 (https://platform.claude.com/docs/en/api/messages and .../agents-and-tools/tool-use/define-tools):
//   POST https://api.anthropic.com/v1/messages with headers x-api-key, anthropic-version (2026-10-21 in the
//   docs' examples) and content-type application/json. Body: model, max_tokens, system, messages, tools
//   [{ name, description, input_schema }], tool_choice { type: "auto" }.
//   Response: type "message", content blocks, stop_reason. A tool call is { type: "tool_use", id, name,
//   input } with input an object. stop_reason "schema_enforcement_failed" means the tool calls must be
//   discarded; "refusal", "max_tokens" and the others give no usable result here.
// Tool calls are candidates only: the orchestrator validates names and arguments against the allowlist and the
// contract (tools.ts) before anything is used. Mock-tested only; never called live (UNVERIFIED).
import { ExternalFailureError } from "../../errors/index.js";
import { modelTools, type ModelTool } from "../../orchestrator/tools.js";
import type { LlmPort, LlmRequest, LlmResponse } from "../../ports/services.js";
import type { TenantContext } from "../../tenancy/context.js";
import { ANTHROPIC_BASE_URL } from "../../tenancy/region.js";
import { checkEndpointOverride, checkTimeout, isRecord, postJson, prepare, type LlmHttpOptions } from "./http.js";
import { dropNulls } from "./openai.js";
import { OPENAI_INSTRUCTIONS, openAiToolDescriptions, openAiToolParameters } from "./openai-tools.js";

export const ANTHROPIC_VERSION = "2026-10-21";
const MAX_TOKENS = 512;
const usableStops = new Set(["tool_use", "end_turn"]);

/** Turns a Messages API body into tool-call candidates. Throws ExternalFailureError if it is not usable. */
export function toolCallsFromMessage(body: unknown): LlmResponse {
  if (!isRecord(body) || body["type"] !== "message" || !Array.isArray(body["content"])) throw new ExternalFailureError("llm");
  const stop = body["stop_reason"];
  if (typeof stop !== "string" || !usableStops.has(stop)) throw new ExternalFailureError("llm");
  const toolCalls: unknown[] = [];
  for (const block of body["content"]) {
    if (!isRecord(block) || block["type"] !== "tool_use") continue;
    const name = block["name"];
    const input = block["input"];
    toolCalls.push({ tool: typeof name === "string" ? name : "", arguments: isRecord(input) ? dropNulls(input) : null });
  }
  return { toolCalls };
}

export class AnthropicLlm implements LlmPort {
  private readonly url: URL;
  private readonly timeoutMs: number;

  constructor(private readonly options: LlmHttpOptions) {
    checkEndpointOverride(options.endpoint);
    this.url = options.endpoint ?? new URL(`${ANTHROPIC_BASE_URL}/messages`);
    this.timeoutMs = checkTimeout(options.timeoutMs);
  }

  async propose(context: TenantContext, request: LlmRequest): Promise<LlmResponse> {
    const tools = modelTools.filter((tool) => request.allowedTools.includes(tool));
    if (tools.length === 0) return { toolCalls: [] };
    const { llm, apiKey } = await prepare(this.options, context, "anthropic");
    const body = {
      model: llm.model,
      max_tokens: MAX_TOKENS,
      system: OPENAI_INSTRUCTIONS,
      messages: [{ role: "user", content: JSON.stringify({ caller_turn: request.turn, missing_slots: request.missingSlots }) }],
      tools: tools.map((name: ModelTool) => ({ name, description: openAiToolDescriptions[name], input_schema: openAiToolParameters[name] })),
      tool_choice: { type: "auto" },
    };
    const parsed = await postJson(this.options, context, this.url, { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION }, body, this.timeoutMs);
    return toolCallsFromMessage(parsed);
  }
}
