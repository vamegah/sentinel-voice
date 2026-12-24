// T-018: call state machine. Every listed transition passes; every unlisted (state, event) pair throws
// (design Correctness Property 3), plus guard, counter and recovery cases.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { InvalidTransitionError } from "../../src/errors/index.js";
import {
  assertLimits,
  callEventTypes,
  callStates,
  hasTransition,
  initialCallState,
  isTerminal,
  recoverFromInvalidTransition,
  transition,
  type CallEvent,
  type CallEventType,
  type CallState,
  type CallStateName,
  type MachineLimits,
} from "../../src/orchestrator/fsm.js";

const limits: MachineLimits = { maxAuthAttempts: 3, maxConsentTimeouts: 2, maxSilenceTimeouts: 3, maxLowConfidenceTurns: 2 };
const at = (name: CallStateName, changes: Partial<CallState> = {}): CallState => ({ ...initialCallState, ...changes, name });
const kinds = (effects: readonly { kind: string }[]) => effects.map((effect) => ("event" in effect ? `audit:${String(effect.event)}` : "prompt" in effect ? `say:${String(effect.prompt)}` : effect.kind));

// One row per transition in design.md "Call and session state machine".
const legal: [string, CallState, CallEvent, CallStateName, string[]][] = [
  ["admitted call starts consent", at("Ringing"), { type: "call_connected", admitted: true }, "ConsentPending", ["audit:call_start", "say:consent"]],
  ["rejected call fails", at("Ringing"), { type: "call_connected", admitted: false }, "Failed", ["audit:call_rejected", "end_call"]],
  ["consent ack", at("ConsentPending"), { type: "consent_ack" }, "Authenticating", ["audit:consent", "say:ask_employee_id"]],
  ["consent decline", at("ConsentPending"), { type: "consent_decline" }, "Declined", ["audit:consent_declined", "say:goodbye", "end_call"]],
  ["first consent timeout re-prompts", at("ConsentPending"), { type: "consent_timeout" }, "ConsentPending", ["say:consent"]],
  ["second consent timeout declines", at("ConsentPending", { consentTimeouts: 1 }), { type: "consent_timeout" }, "Declined", ["audit:consent_declined", "say:goodbye", "end_call"]],
  ["matching ID", at("Authenticating"), { type: "id_input", matched: true }, "Collecting", ["audit:auth_ok", "say:next_slot"]],
  ["wrong ID retries", at("Authenticating"), { type: "id_input", matched: false }, "Authenticating", ["audit:auth_fail", "say:retry_employee_id_dtmf"]],
  ["third wrong ID locks", at("Authenticating", { authFailures: 2 }), { type: "id_input", matched: false }, "AuthFailed", ["audit:auth_fail", "lock_employee_id", "audit:auth_locked", "say:goodbye", "end_call"]],
  ["utterance, more slots needed", at("Collecting"), { type: "utterance", critical: false, complete: false }, "Collecting", ["say:next_slot"]],
  ["utterance completes slots", at("Collecting"), { type: "utterance", critical: false, complete: true }, "Confirming", ["say:read_back"]],
  ["critical utterance escalates", at("Collecting"), { type: "utterance", critical: true, complete: false }, "Escalating", ["audit:escalation_decided", "say:connecting_responder", "start_handoff"]],
  ["low confidence re-asks", at("Collecting"), { type: "low_confidence" }, "Collecting", ["say:repeat_please"]],
  ["repeated low confidence switches to DTMF", at("Collecting", { lowConfidenceTurns: 1 }), { type: "low_confidence" }, "Collecting", ["set_input_mode", "say:switch_to_dtmf"]],
  ["caller asks for keypad", at("Collecting"), { type: "dtmf_mode" }, "Collecting", ["set_input_mode", "say:switch_to_dtmf"]],
  ["silence prompts", at("Collecting"), { type: "silence_timeout" }, "Collecting", ["say:still_there"]],
  ["repeated silence abandons", at("Collecting", { silenceTimeouts: 2 }), { type: "silence_timeout" }, "Abandoned", ["audit:call_abandoned", "end_call"]],
  ["caller confirms", at("Confirming"), { type: "caller_confirms", complete: true }, "Finalizing", ["finalize_report"]],
  ["caller corrects", at("Confirming"), { type: "caller_corrects" }, "Collecting", ["say:next_slot"]],
  ["audit and ticket done", at("Finalizing"), { type: "finalized" }, "Completed", ["audit:report_finalized", "say:confirmation_with_reference", "end_call"]],
  ["ticket failed, S1 or S2", at("Finalizing"), { type: "ticket_failed", notifyResponder: true }, "Completed", ["audit:ticket_failed", "queue_ticket_retry", "notify_responder", "say:report_received_ticket_pending", "end_call"]],
  ["ticket failed, S3 or S4", at("Finalizing"), { type: "ticket_failed", notifyResponder: false }, "Completed", ["audit:ticket_failed", "queue_ticket_retry", "say:report_received_ticket_pending", "end_call"]],
  ["handoff started", at("Escalating"), { type: "handoff_started" }, "Escalated", ["audit:handoff_started"]],
  ["handoff failed, call continues", at("Escalating"), { type: "handoff_failed", canContinue: true }, "Collecting", ["audit:handoff_failed", "notify_responder", "say:handoff_failed_fallback"]],
  ["handoff failed, call cannot continue", at("Escalating"), { type: "handoff_failed", canContinue: false }, "Failed", ["audit:handoff_failed", "notify_responder", "audit:call_failed", "say:safe_error", "end_call"]],
  ["caller hangs up while collecting", at("Collecting"), { type: "call_ended" }, "Abandoned", ["audit:call_ended", "audit:call_abandoned"]],
  ["caller hangs up while finalizing", at("Finalizing"), { type: "call_ended" }, "Completed", ["audit:call_ended", "finalize_report"]],
  ["WebSocket drop with valid reconnect", at("Confirming"), { type: "ws_dropped", reconnectValid: true }, "Confirming", ["restore_state"]],
];

describe("legal transitions", () => {
  it.each(legal)("%s", (_name, state, event, next, effects) => {
    const result = transition(state, event, limits);
    expect(result.state.name).toBe(next);
    expect(kinds(result.effects)).toEqual(effects);
  });

  it("every effect list that ends a call ends with end_call", () => {
    for (const [, state, event] of legal) {
      const effects = kinds(transition(state, event, limits).effects);
      const index = effects.indexOf("end_call");
      if (index >= 0) expect(index).toBe(effects.length - 1);
    }
  });
});

describe("table closure (Correctness Property 3)", () => {
  const sample: Record<CallEventType, CallEvent> = {
    call_connected: { type: "call_connected", admitted: true },
    consent_ack: { type: "consent_ack" },
    consent_decline: { type: "consent_decline" },
    consent_timeout: { type: "consent_timeout" },
    id_input: { type: "id_input", matched: true },
    utterance: { type: "utterance", critical: false, complete: false },
    low_confidence: { type: "low_confidence" },
    dtmf_mode: { type: "dtmf_mode" },
    silence_timeout: { type: "silence_timeout" },
    caller_confirms: { type: "caller_confirms", complete: true },
    caller_corrects: { type: "caller_corrects" },
    finalized: { type: "finalized" },
    ticket_failed: { type: "ticket_failed", notifyResponder: false },
    handoff_started: { type: "handoff_started" },
    handoff_failed: { type: "handoff_failed", canContinue: true },
    call_ended: { type: "call_ended" },
    ws_dropped: { type: "ws_dropped", reconnectValid: true },
  };
  const pairs = callStates.flatMap((name) => callEventTypes.map((type) => [name, type] as const));
  const unlisted = pairs.filter(([name, type]) => !hasTransition(name, type));

  it("has exactly the expected number of listed pairs", () => {
    // 15 explicit handlers in the table, plus call_ended and ws_dropped for each of the 7 live states.
    expect(pairs.length - unlisted.length).toBe(15 + 2 * 7);
  });

  it.each(unlisted)("%s + %s throws InvalidTransitionError", (name, type) => {
    expect(() => transition(at(name), sample[type], limits)).toThrow(InvalidTransitionError);
  });

  it("every terminal state rejects every event", () => {
    for (const name of callStates.filter(isTerminal)) {
      for (const type of callEventTypes) expect(hasTransition(name, type)).toBe(false);
    }
  });

  it.each<[CallStateName, CallEvent]>([
    ["Confirming", { type: "caller_confirms", complete: false }],
    ["Collecting", { type: "ws_dropped", reconnectValid: false }],
  ])("a failed guard in %s throws", (name, event) => {
    expect(() => transition(at(name), event, limits)).toThrow(InvalidTransitionError);
  });

  it("random event sequences only ever reach listed states, and terminal states never change (property test)", async () => {
    const eventArbitrary = fc.constantFrom(...callEventTypes).chain((type) => {
      const base = sample[type];
      return fc.boolean().map((flag): CallEvent => {
        switch (base.type) {
          case "call_connected":
            return { type: base.type, admitted: flag };
          case "id_input":
            return { type: base.type, matched: flag };
          case "utterance":
            return { type: base.type, critical: flag, complete: !flag };
          case "caller_confirms":
            return { type: base.type, complete: flag };
          case "ticket_failed":
            return { type: base.type, notifyResponder: flag };
          case "handoff_failed":
            return { type: base.type, canContinue: flag };
          case "ws_dropped":
            return { type: base.type, reconnectValid: flag };
          default:
            return base;
        }
      });
    });
    await fc.assert(
      fc.property(fc.array(eventArbitrary, { maxLength: 40 }), (events) => {
        let state = initialCallState;
        for (const event of events) {
          const before = state;
          try {
            state = transition(state, event, limits).state;
          } catch (error) {
            if (!(error instanceof InvalidTransitionError)) return false;
            state = recoverFromInvalidTransition(state).state;
          }
          if (!callStates.includes(state.name)) return false;
          if (isTerminal(before.name) && state.name !== before.name) return false;
        }
        return true;
      }),
      { numRuns: 2000 },
    );
  });
});

describe("recovery", () => {
  it("moves a live call to Failed with a safe message and ends it", () => {
    const result = recoverFromInvalidTransition(at("Collecting"));
    expect(result.state.name).toBe("Failed");
    expect(kinds(result.effects)).toEqual(["audit:call_failed", "say:safe_error", "end_call"]);
  });

  it("leaves a finished call untouched", () => {
    for (const name of ["Completed", "Escalated", "AuthFailed", "Declined", "Abandoned", "Failed"] as const) {
      const result = recoverFromInvalidTransition(at(name));
      expect(result.state.name).toBe(name);
      expect(result.effects).toEqual([]);
    }
  });
});

describe("counters and limits", () => {
  it("resets silence and low-confidence counters after a successful utterance", () => {
    const result = transition(at("Collecting", { silenceTimeouts: 2, lowConfidenceTurns: 1 }), { type: "utterance", critical: false, complete: false }, limits);
    expect(result.state.silenceTimeouts).toBe(0);
    expect(result.state.lowConfidenceTurns).toBe(0);
  });

  it("locks after exactly maxAuthAttempts failures", () => {
    let state = at("Authenticating");
    for (let attempt = 1; attempt < limits.maxAuthAttempts; attempt += 1) {
      state = transition(state, { type: "id_input", matched: false }, limits).state;
      expect(state.name).toBe("Authenticating");
    }
    expect(transition(state, { type: "id_input", matched: false }, limits).state.name).toBe("AuthFailed");
  });

  it("validates limits", () => {
    expect(() => assertLimits(limits)).not.toThrow();
    expect(() => assertLimits({ ...limits, maxSilenceTimeouts: 0 })).toThrow(RangeError);
    expect(() => assertLimits({ ...limits, maxAuthAttempts: 2.5 })).toThrow(RangeError);
  });
});
