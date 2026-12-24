// LLM tool-call interpretation (T-023, hardened in T-024; requirements 5, steering rule 30). Everything the
// model returns is untrusted. Only tools on the allowlist for the current state are used, and their
// arguments are validated by the domain before use. Anything else is ignored and counted, never executed.
// The model never supplies tenant, role, call ID or ticket target (contracts/schemas/llm-tools.schema.json).
import { severityLevels, type SeverityLevel } from "../domain/severity.js";
import { validateSlotUpdate, type SlotUpdate } from "../domain/slots.js";
import type { LlmResponse } from "../ports/services.js";

/** Tools the model may call while collecting slots. lookup_employee and create_ticket are never offered to it. */
export const collectingTools = ["extract_incident_fields", "classify_severity"] as const;

export interface TurnInterpretation {
  readonly slotUpdate: SlotUpdate;
  readonly proposedLevel?: SeverityLevel;
  /** Tool calls that were rejected: unknown or disallowed tools, or arguments that failed validation. */
  readonly rejected: number;
  /** True when at least one allowed tool call was valid. */
  readonly usable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function interpretToolCalls(response: LlmResponse, allowed: readonly string[] = collectingTools): TurnInterpretation {
  let slotUpdate: SlotUpdate = {};
  let proposedLevel: SeverityLevel | undefined;
  let rejected = 0;
  let usable = false;
  const calls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
  for (const call of calls.slice(0, 8)) {
    if (!isRecord(call) || typeof call["tool"] !== "string" || !allowed.includes(call["tool"]) || !isRecord(call["arguments"])) {
      rejected += 1;
      continue;
    }
    const keys = Object.keys(call);
    if (keys.some((key) => key !== "tool" && key !== "arguments")) {
      rejected += 1;
      continue;
    }
    const args = call["arguments"];
    if (call["tool"] === "extract_incident_fields") {
      try {
        slotUpdate = { ...slotUpdate, ...validateSlotUpdate(args) };
        usable = true;
      } catch {
        rejected += 1;
      }
    } else if (call["tool"] === "classify_severity") {
      const level = args["proposed_level"];
      const extra = Object.keys(args).some((key) => key !== "proposed_level" && key !== "rationale");
      const rationaleOk = args["rationale"] === undefined || (typeof args["rationale"] === "string" && args["rationale"].length <= 500);
      if (typeof level === "string" && (severityLevels as readonly string[]).includes(level) && !extra && rationaleOk) {
        proposedLevel = level as SeverityLevel;
        usable = true;
      } else {
        rejected += 1;
      }
    } else {
      rejected += 1;
    }
  }
  rejected += Math.max(0, calls.length - 8);
  return proposedLevel === undefined ? { slotUpdate, rejected, usable } : { slotUpdate, proposedLevel, rejected, usable };
}
