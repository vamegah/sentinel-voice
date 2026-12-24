// LLM tool-call interpretation (T-023, hardened in T-024; requirements 5, steering rule 30, design
// Correctness Property 10). Everything the model returns is untrusted:
// - Only tools on the allowlist for the current call state are considered (toolsForState).
// - A call must be exactly { tool, arguments } with an object for arguments; anything else is rejected.
// - Arguments are validated by the domain, which is never looser than contracts/schemas/llm-tools.schema.json.
// - The model never supplies tenant, role, call ID, employee, ticket target or idempotency key: there is no
//   field for them, unknown fields are rejected, and the service sets those values itself.
// - lookup_employee and create_ticket are never offered to the model. The service verifies IDs with fixed
//   rules (interpret.ts) and creates tickets only after the caller confirms (state machine).
// - Model text is never spoken or stored; prompts come from prompts.ts.
import { severityLevels, type SeverityLevel } from "../domain/severity.js";
import { validateSlotUpdate, type SlotUpdate } from "../domain/slots.js";
import type { LlmResponse } from "../ports/services.js";
import type { CallStateName } from "./fsm.js";

export const modelTools = ["extract_incident_fields", "classify_severity"] as const;
export type ModelTool = (typeof modelTools)[number];

/** Tools the model may call while collecting slots. */
export const collectingTools: readonly ModelTool[] = modelTools;

/** The tool allowlist per call state. The model is consulted only while collecting. */
export function toolsForState(state: CallStateName): readonly ModelTool[] {
  return state === "Collecting" ? collectingTools : [];
}

/** Maximum tool calls read from one response; the rest are rejected. */
export const maxToolCallsPerTurn = 8;

export interface TurnInterpretation {
  readonly slotUpdate: SlotUpdate;
  readonly proposedLevel?: SeverityLevel;
  /** Tool calls that were rejected: unknown or disallowed tools, bad shape, or arguments that failed validation. */
  readonly rejected: number;
  /** True when at least one allowed tool call was valid. */
  readonly usable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/** Validates classify_severity arguments exactly as the contract does (classifySeverityInput). */
function parseClassify(args: Record<string, unknown>): SeverityLevel | undefined {
  if (!hasOnlyKeys(args, ["proposed_level", "rationale"])) return undefined;
  const level = args["proposed_level"];
  const rationale = args["rationale"];
  if (typeof level !== "string" || !(severityLevels as readonly string[]).includes(level)) return undefined;
  if (rationale !== undefined && (typeof rationale !== "string" || rationale.length < 1 || rationale.length > 500)) return undefined;
  return level as SeverityLevel;
}

export function interpretToolCalls(response: LlmResponse, allowed: readonly string[] = collectingTools): TurnInterpretation {
  let slotUpdate: SlotUpdate = {};
  let proposedLevel: SeverityLevel | undefined;
  let rejected = 0;
  let usable = false;
  const calls: readonly unknown[] = Array.isArray(response.toolCalls) ? response.toolCalls : [];
  for (const call of calls.slice(0, maxToolCallsPerTurn)) {
    if (!isRecord(call) || !hasOnlyKeys(call, ["tool", "arguments"]) || typeof call["tool"] !== "string" || !allowed.includes(call["tool"])) {
      rejected += 1;
      continue;
    }
    const args = call["arguments"];
    if (!isRecord(args)) {
      rejected += 1;
      continue;
    }
    if (call["tool"] === "extract_incident_fields") {
      try {
        slotUpdate = { ...slotUpdate, ...validateSlotUpdate(args) };
        usable = true;
      } catch {
        rejected += 1;
      }
    } else if (call["tool"] === "classify_severity") {
      const level = parseClassify(args);
      if (level === undefined) {
        rejected += 1;
      } else {
        proposedLevel = level;
        usable = true;
      }
    } else {
      rejected += 1;
    }
  }
  rejected += Math.max(0, calls.length - maxToolCallsPerTurn);
  return proposedLevel === undefined ? { slotUpdate, rejected, usable } : { slotUpdate, proposedLevel, rejected, usable };
}
