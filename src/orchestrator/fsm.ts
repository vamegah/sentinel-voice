// Call and session state machine (T-018; design Architecture "Call and session state machine",
// steering rule 30, design Correctness Property 3). Pure and table-driven.
//
// The orchestrator computes every guard fact with domain functions (identity check, rules engine,
// slot completeness, reconnect validity) and passes it in the event. The machine only decides the next
// state and the effects to run; it performs no I/O. Any (state, event) pair that is not in the table
// throws InvalidTransitionError; recoverFromInvalidTransition then moves a live call to Failed.
import { InvalidTransitionError } from "../errors/index.js";

export const callStates = [
  "Ringing",
  "ConsentPending",
  "Authenticating",
  "Collecting",
  "Confirming",
  "Finalizing",
  "Escalating",
  "Completed",
  "Escalated",
  "AuthFailed",
  "Declined",
  "Abandoned",
  "Failed",
] as const;
export type CallStateName = (typeof callStates)[number];

export const terminalStates: readonly CallStateName[] = ["Completed", "Escalated", "AuthFailed", "Declined", "Abandoned", "Failed"];

export type CallEvent =
  | { readonly type: "call_connected"; readonly admitted: boolean }
  | { readonly type: "consent_ack" }
  | { readonly type: "consent_decline" }
  | { readonly type: "consent_timeout" }
  | { readonly type: "id_input"; readonly matched: boolean }
  | { readonly type: "utterance"; readonly critical: boolean; readonly complete: boolean }
  | { readonly type: "low_confidence" }
  | { readonly type: "dtmf_mode" }
  | { readonly type: "silence_timeout" }
  | { readonly type: "caller_confirms"; readonly complete: boolean }
  | { readonly type: "caller_corrects" }
  | { readonly type: "finalized" }
  | { readonly type: "ticket_failed"; readonly notifyResponder: boolean }
  | { readonly type: "handoff_started" }
  | { readonly type: "handoff_failed"; readonly canContinue: boolean }
  | { readonly type: "call_ended" }
  | { readonly type: "ws_dropped"; readonly reconnectValid: boolean };

export type CallEventType = CallEvent["type"];
export const callEventTypes: readonly CallEventType[] = [
  "call_connected",
  "consent_ack",
  "consent_decline",
  "consent_timeout",
  "id_input",
  "utterance",
  "low_confidence",
  "dtmf_mode",
  "silence_timeout",
  "caller_confirms",
  "caller_corrects",
  "finalized",
  "ticket_failed",
  "handoff_started",
  "handoff_failed",
  "call_ended",
  "ws_dropped",
];

/** Audit event types from contracts/schemas/audit-event.schema.json that the machine can request. */
export type AuditEventType =
  | "call_start"
  | "call_rejected"
  | "consent"
  | "consent_declined"
  | "auth_ok"
  | "auth_fail"
  | "auth_locked"
  | "escalation_decided"
  | "handoff_started"
  | "handoff_failed"
  | "report_finalized"
  | "ticket_failed"
  | "call_abandoned"
  | "call_failed"
  | "call_ended";

export type Prompt =
  | "consent"
  | "ask_employee_id"
  | "retry_employee_id_dtmf"
  | "next_slot"
  | "read_back"
  | "repeat_please"
  | "switch_to_dtmf"
  | "still_there"
  | "confirmation_with_reference"
  | "report_received_ticket_pending"
  | "connecting_responder"
  | "handoff_failed_fallback"
  | "safe_error"
  | "goodbye";

export type Effect =
  | { readonly kind: "audit"; readonly event: AuditEventType }
  | { readonly kind: "say"; readonly prompt: Prompt }
  | { readonly kind: "set_input_mode"; readonly mode: "dtmf" }
  | { readonly kind: "lock_employee_id" }
  | { readonly kind: "finalize_report" }
  | { readonly kind: "queue_ticket_retry" }
  | { readonly kind: "notify_responder" }
  | { readonly kind: "start_handoff" }
  | { readonly kind: "restore_state" }
  | { readonly kind: "end_call" };

export interface CallState {
  readonly name: CallStateName;
  readonly inputMode: "speech" | "dtmf";
  readonly authFailures: number;
  readonly consentTimeouts: number;
  readonly silenceTimeouts: number;
  readonly lowConfidenceTurns: number;
}

export interface MachineLimits {
  /** Failed ID attempts before lockout (D-03: 3). */
  readonly maxAuthAttempts: number;
  /** Consent timeouts before the call is treated as declined (design: 2). */
  readonly maxConsentTimeouts: number;
  /** Silence timeouts in a row before the call is abandoned. */
  readonly maxSilenceTimeouts: number;
  /** Low-confidence turns before switching to DTMF. */
  readonly maxLowConfidenceTurns: number;
}

export interface TransitionResult {
  readonly state: CallState;
  readonly effects: readonly Effect[];
}

export const initialCallState: CallState = {
  name: "Ringing",
  inputMode: "speech",
  authFailures: 0,
  consentTimeouts: 0,
  silenceTimeouts: 0,
  lowConfidenceTurns: 0,
};

const audit = (event: AuditEventType): Effect => ({ kind: "audit", event });
const say = (prompt: Prompt): Effect => ({ kind: "say", prompt });
const end: Effect = { kind: "end_call" };

export function isTerminal(name: CallStateName): boolean {
  return terminalStates.includes(name);
}

type Handler = (state: CallState, event: CallEvent, limits: MachineLimits) => TransitionResult | undefined;

function to(state: CallState, name: CallStateName, effects: Effect[], changes: Partial<CallState> = {}): TransitionResult {
  return { state: { ...state, ...changes, name }, effects };
}

/** The transition table. A handler returning undefined means its guard failed: the pair is not allowed. */
const table: Partial<Record<CallStateName, Partial<Record<CallEventType, Handler>>>> = {
  Ringing: {
    call_connected: (s, e) =>
      e.type !== "call_connected"
        ? undefined
        : e.admitted
          ? to(s, "ConsentPending", [audit("call_start"), say("consent")])
          : to(s, "Failed", [audit("call_rejected"), end]),
  },
  ConsentPending: {
    consent_ack: (s) => to(s, "Authenticating", [audit("consent"), say("ask_employee_id")]),
    consent_decline: (s) => to(s, "Declined", [audit("consent_declined"), say("goodbye"), end]),
    consent_timeout: (s, _e, limits) => {
      const count = s.consentTimeouts + 1;
      return count >= limits.maxConsentTimeouts
        ? to(s, "Declined", [audit("consent_declined"), say("goodbye"), end], { consentTimeouts: count })
        : to(s, "ConsentPending", [say("consent")], { consentTimeouts: count });
    },
  },
  Authenticating: {
    id_input: (s, e, limits) => {
      if (e.type !== "id_input") return undefined;
      if (e.matched) return to(s, "Collecting", [audit("auth_ok"), say("next_slot")]);
      const failures = s.authFailures + 1;
      return failures >= limits.maxAuthAttempts
        ? to(s, "AuthFailed", [audit("auth_fail"), { kind: "lock_employee_id" }, audit("auth_locked"), say("goodbye"), end], { authFailures: failures })
        : to(s, "Authenticating", [audit("auth_fail"), say("retry_employee_id_dtmf")], { authFailures: failures });
    },
  },
  Collecting: {
    utterance: (s, e) => {
      if (e.type !== "utterance") return undefined;
      const reset = { silenceTimeouts: 0, lowConfidenceTurns: 0 };
      if (e.critical) return to(s, "Escalating", [audit("escalation_decided"), say("connecting_responder"), { kind: "start_handoff" }], reset);
      return e.complete ? to(s, "Confirming", [say("read_back")], reset) : to(s, "Collecting", [say("next_slot")], reset);
    },
    low_confidence: (s, _e, limits) => {
      const turns = s.lowConfidenceTurns + 1;
      return turns >= limits.maxLowConfidenceTurns
        ? to(s, "Collecting", [{ kind: "set_input_mode", mode: "dtmf" }, say("switch_to_dtmf")], { lowConfidenceTurns: turns, inputMode: "dtmf" })
        : to(s, "Collecting", [say("repeat_please")], { lowConfidenceTurns: turns });
    },
    dtmf_mode: (s) => to(s, "Collecting", [{ kind: "set_input_mode", mode: "dtmf" }, say("switch_to_dtmf")], { inputMode: "dtmf" }),
    silence_timeout: (s, _e, limits) => {
      const count = s.silenceTimeouts + 1;
      return count >= limits.maxSilenceTimeouts
        ? to(s, "Abandoned", [audit("call_abandoned"), end], { silenceTimeouts: count })
        : to(s, "Collecting", [say("still_there")], { silenceTimeouts: count });
    },
  },
  Confirming: {
    caller_confirms: (s, e) => (e.type === "caller_confirms" && e.complete ? to(s, "Finalizing", [{ kind: "finalize_report" }]) : undefined),
    caller_corrects: (s) => to(s, "Collecting", [say("next_slot")]),
  },
  Finalizing: {
    finalized: (s) => to(s, "Completed", [audit("report_finalized"), say("confirmation_with_reference"), end]),
    ticket_failed: (s, e) =>
      e.type !== "ticket_failed"
        ? undefined
        : to(s, "Completed", [
            audit("ticket_failed"),
            { kind: "queue_ticket_retry" },
            ...(e.notifyResponder ? [{ kind: "notify_responder" } as const] : []),
            say("report_received_ticket_pending"),
            end,
          ]),
  },
  Escalating: {
    handoff_started: (s) => to(s, "Escalated", [audit("handoff_started")]),
    handoff_failed: (s, e) =>
      e.type !== "handoff_failed"
        ? undefined
        : e.canContinue
          ? to(s, "Collecting", [audit("handoff_failed"), { kind: "notify_responder" }, say("handoff_failed_fallback")])
          : to(s, "Failed", [audit("handoff_failed"), { kind: "notify_responder" }, audit("call_failed"), say("safe_error"), end]),
  },
};

const liveStates = callStates.filter((name) => !isTerminal(name));

// call_ended applies to every non-terminal state: Abandoned, or Completed if the report is being finalized.
for (const name of liveStates) {
  const handlers = (table[name] ??= {});
  handlers.call_ended = (s) =>
    s.name === "Finalizing" ? to(s, "Completed", [audit("call_ended"), { kind: "finalize_report" }]) : to(s, "Abandoned", [audit("call_ended"), audit("call_abandoned")]);
  // ws_dropped with a valid reconnect buffer (INT-12) keeps the state and restores it by call SID.
  handlers.ws_dropped = (s, e) => (e.type === "ws_dropped" && e.reconnectValid ? to(s, s.name, [{ kind: "restore_state" }]) : undefined);
}

/** Applies one event. Throws InvalidTransitionError for any pair not in the table, or a failed guard. */
export function transition(state: CallState, event: CallEvent, limits: MachineLimits): TransitionResult {
  const handler = table[state.name]?.[event.type];
  const result = handler?.(state, event, limits);
  if (result === undefined) throw new InvalidTransitionError(state.name, event.type);
  return result;
}

/** Whether a (state, event type) pair has an entry in the table (its guard may still reject the event). */
export function hasTransition(name: CallStateName, eventType: CallEventType): boolean {
  return table[name]?.[eventType] !== undefined;
}

/**
 * Recovery after InvalidTransitionError: a live call moves to Failed with a safe spoken message and
 * ends; a call already in a terminal state stays there with no effects (a late event cannot reopen or
 * overwrite a finished call).
 */
export function recoverFromInvalidTransition(state: CallState): TransitionResult {
  if (isTerminal(state.name)) return { state, effects: [] };
  return to(state, "Failed", [audit("call_failed"), say("safe_error"), end]);
}

export function assertLimits(limits: MachineLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value < 1 || value > 10) throw new RangeError(`${name} must be an integer from 1 to 10`);
  }
}
