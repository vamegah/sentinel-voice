// Gemini Interactions API adapter for LlmPort (T-049; D-08; INT-39). Contract from the Gemini API docs, read
// 2026-12-26 (https://aistudio.google.com/docs/interactions.md, .../docs/function-calling and
// .../api-reference/interactions-api/create-interaction). The Interactions API is generally available and
// recommended for new projects; generateContent is legacy but supported.
//   POST https://generativelanguage.googleapis.com/v1beta/interactions with header x-goog-api-key. Body:
//   model, input (a string), system_instruction, tools [{ type: "function", name, description, parameters }],
//   generation_config { tool_choice: "auto", max_output_tokens }, store false (stored interactions are kept
//   55 days on the paid tier and 1 day on the free tier).
//   Response: status (completed, requires_action, incomplete, failed, ...) and steps; a tool call is
//   { type: "function_call", id, name, arguments } with arguments an object, under status requires_action.
// Tool calls are candidates only (validated in tools.ts). Mock-tested only; never called live (UNVERIFIED).
import { ExternalFailureError } from "../../errors/index.js";
import { modelTools, type ModelTool } from "../../orchestrator/tools.js";
import type { LlmPort, LlmRequest, LlmResponse } from "../../ports/services.js";
import type { TenantContext } from "../../tenancy/context.js";
import { GEMINI_BASE_URL } from "../../tenancy/region.js";
import { checkEndpointOverride, checkTimeout, isRecord, postJson, prepare, type LlmHttpOptions } from "./http.js";
import { dropNulls } from "./openai.js";
import { OPENAI_INSTRUCTIONS, openAiToolDescriptions, openAiToolParameters } from "./openai-tools.js";

const MAX_OUTPUT_TOKENS = 512;
const usableStatuses = new Set(["completed", "requires_action"]);

/** Turns an Interaction resource into tool-call candidates. Throws ExternalFailureError if it is not usable. */
export function toolCallsFromInteraction(body: unknown): LlmResponse {
  if (!isRecord(body) || typeof body["status"] !== "string" || !usableStatuses.has(body["status"]) || !Array.isArray(body["steps"])) {
    throw new ExternalFailureError("llm");
  }
  const toolCalls: unknown[] = [];
  for (const step of body["steps"]) {
    if (!isRecord(step) || step["type"] !== "function_call") continue;
    const name = step["name"];
    const args = step["arguments"];
    toolCalls.push({ tool: typeof name === "string" ? name : "", arguments: isRecord(args) ? dropNulls(args) : null });
  }
  return { toolCalls };
}

export class GeminiLlm implements LlmPort {
  private readonly url: URL;
  private readonly timeoutMs: number;

  constructor(private readonly options: LlmHttpOptions) {
    checkEndpointOverride(options.endpoint);
    this.url = options.endpoint ?? new URL(`${GEMINI_BASE_URL}/interactions`);
    this.timeoutMs = checkTimeout(options.timeoutMs);
  }

  async propose(context: TenantContext, request: LlmRequest): Promise<LlmResponse> {
    const tools = modelTools.filter((tool) => request.allowedTools.includes(tool));
    if (tools.length === 0) return { toolCalls: [] };
    const { llm, apiKey } = await prepare(this.options, context, "gemini");
    const body = {
      model: llm.model,
      store: false,
      system_instruction: OPENAI_INSTRUCTIONS,
      input: JSON.stringify({ caller_turn: request.turn, missing_slots: request.missingSlots }),
      tools: tools.map((name: ModelTool) => ({ type: "function", name, description: openAiToolDescriptions[name], parameters: openAiToolParameters[name] })),
      generation_config: { tool_choice: "auto", max_output_tokens: MAX_OUTPUT_TOKENS },
    };
    const parsed = await postJson(this.options, context, this.url, { "x-goog-api-key": apiKey }, body, this.timeoutMs);
    return toolCallsFromInteraction(parsed);
  }
}
