// Escalation decision (T-015; requirements 4.3 and 6 "Human Handoff", design state machine and
// Correctness Property 2). Pure and deterministic: the decision depends only on the rules-engine level,
// never on LLM output, so a critical incident always reaches a human.
import { severityLevels, type SeverityLevel } from "./severity.js";

export type EscalationDecision =
  | { readonly escalate: true; readonly reasonCode: "critical_incident" }
  | { readonly escalate: false };

/**
 * Decides whether a call must be handed to the on-call responder now.
 * S1 (critical) always escalates; S2 to S4 do not. Called whenever the rules result changes during
 * Collecting, so escalation happens as soon as the slots make the incident critical.
 */
export function decideEscalation(level: SeverityLevel): EscalationDecision {
  assertLevel(level);
  return level === "S1" ? { escalate: true, reasonCode: "critical_incident" } : { escalate: false };
}

/**
 * Whether the responder is notified when ticket delivery is exhausted (design state machine:
 * Finalizing on ticket_failed notifies the responder for S1 or S2).
 */
export function notifyResponderOnTicketFailure(level: SeverityLevel): boolean {
  assertLevel(level);
  return level === "S1" || level === "S2";
}

function assertLevel(level: SeverityLevel): void {
  if (!(severityLevels as readonly string[]).includes(level)) throw new RangeError("unknown severity level");
}
