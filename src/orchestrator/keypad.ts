// Keypad entry assembly (T-035; requirements 4.1 DTMF fallback and 4.2 ID entry; M1 gate finding F-6).
// Pure. Conversation Relay sends one dtmf message per keypress (INT-29, INT-30), so multi-key entries are
// assembled here from a buffer kept in the shared call session (D-16), which survives a reconnect to
// another instance. Keys: 0-9 are input, # submits what was typed, * clears it. A pause after a partial
// entry is turned into a # by the ingress (src/ingress/input.ts), so a timeout submits the entry.
import type { ImmediateRisk, IncidentSlots, RequiredSlot } from "../domain/slots.js";
import { missingSlots } from "../domain/slots.js";
import type { CallState } from "./fsm.js";

/** What the current question accepts from the keypad. */
export type KeypadExpectation =
  | { readonly kind: "single" }
  | { readonly kind: "digits"; readonly length: number }
  | { readonly kind: "number"; readonly maxDigits: number }
  | { readonly kind: "none" };

/** Length of an employee ID (requirements 4.2). */
export const EMPLOYEE_ID_DIGITS = 4;
/** Longest people count accepted from the keypad (the slot allows 0 to 1000). */
export const PEOPLE_COUNT_MAX_DIGITS = 4;

/** Slots that have a keypad form, asked as keypad questions in DTMF mode. */
export const keypadSlots: readonly RequiredSlot[] = ["people_involved", "immediate_risk"];

/** The keypad expectation for a call state. In Collecting it depends on input mode and the next missing slot. */
export function expectationFor(state: CallState, slots: IncidentSlots): KeypadExpectation {
  switch (state.name) {
    case "ConsentPending":
    case "Confirming":
      return { kind: "single" };
    case "Authenticating":
      return { kind: "digits", length: EMPLOYEE_ID_DIGITS };
    case "Collecting": {
      if (state.inputMode !== "dtmf") return { kind: "none" };
      const next = missingSlots(slots)[0];
      if (next === "immediate_risk") return { kind: "single" };
      if (next === "people_involved") return { kind: "number", maxDigits: PEOPLE_COUNT_MAX_DIGITS };
      return { kind: "none" };
    }
    default:
      return { kind: "none" };
  }
}

export type KeyResult =
  | { readonly status: "complete"; readonly entry: string; readonly buffer: "" }
  | { readonly status: "pending"; readonly buffer: string }
  | { readonly status: "ignored"; readonly buffer: string };

const digitKey = /^[0-9]$/;

/** Applies one keypress to the buffer under the current expectation. */
export function pressKey(buffer: string, key: string, expectation: KeypadExpectation): KeyResult {
  if (expectation.kind === "none") return { status: "ignored", buffer: "" };
  if (key === "*") return { status: "pending", buffer: "" };
  if (key === "#") return buffer === "" ? { status: "ignored", buffer } : { status: "complete", entry: buffer, buffer: "" };
  if (!digitKey.test(key)) return { status: "ignored", buffer };
  if (expectation.kind === "single") return { status: "complete", entry: key, buffer: "" };
  const next = buffer + key;
  const limit = expectation.kind === "digits" ? expectation.length : expectation.maxDigits;
  return next.length >= limit ? { status: "complete", entry: next, buffer: "" } : { status: "pending", buffer: next };
}

/** Keypad answer to the immediate-danger question: 1 yes, 2 no, 3 not sure. */
export function immediateRiskFromKey(entry: string): ImmediateRisk | undefined {
  return entry === "1" ? "yes" : entry === "2" ? "no" : entry === "3" ? "unknown" : undefined;
}

/** Keypad people count. Returns undefined outside 0 to 1000. */
export function peopleCountFromKeys(entry: string): number | undefined {
  if (!/^[0-9]{1,4}$/.test(entry)) return undefined;
  const count = Number(entry);
  return count <= 1000 ? count : undefined;
}
