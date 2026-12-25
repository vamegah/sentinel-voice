// Spoken prompts (T-023). Fixed English text (OQ-18: English only), so what the caller hears for consent,
// authentication and confirmation never depends on model output. The consent text comes from the tenant
// configuration. Read-back repeats the caller's own slot values to them; it is spoken, never logged.
import type { CompleteIncidentSlots, IncidentSlots, RequiredSlot } from "../domain/slots.js";
import type { Prompt } from "./fsm.js";

const slotQuestions: Readonly<Record<RequiredSlot, string>> = {
  location: "Where did this happen?",
  hazard_type: "What happened? Tell me about the hazard.",
  people_involved: "How many people were involved, and was anyone hurt?",
  immediate_risk: "Is there still an immediate danger right now?",
  corrective_action_taken: "What has been done so far to make it safe?",
};

/** Keypad forms of the questions that have a keypad answer (T-035; keypad.ts). */
const keypadQuestions: Readonly<Partial<Record<RequiredSlot, string>>> = {
  people_involved: "How many people were involved? Enter the number on the keypad, then press pound.",
  immediate_risk: "Is there still an immediate danger right now? Press 1 for yes, 2 for no, or 3 if you are not sure.",
};
export function questionFor(missing: readonly RequiredSlot[], inputMode: "speech" | "dtmf" = "speech"): string {
  const next = missing[0];
  if (next === undefined) return "Thank you.";
  return (inputMode === "dtmf" ? keypadQuestions[next] : undefined) ?? slotQuestions[next];
}

export function readBack(slots: CompleteIncidentSlots): string {
  const people = slots.people_involved;
  const injured = people.injured_count === undefined ? "" : `, ${String(people.injured_count)} injured`;
  const risk = slots.immediate_risk === "yes" ? "yes" : slots.immediate_risk === "no" ? "no" : "not sure";
  return [
    "Here is what I have.",
    `Location: ${slots.location}.`,
    `What happened: ${slots.hazard_type}.`,
    `People involved: ${String(people.count)}${injured}.`,
    `Immediate danger: ${risk}.`,
    `Action taken: ${slots.corrective_action_taken}.`,
    "Is that correct? Say yes or press 1. Say no or press 2 to change it.",
  ].join(" ");
}

export interface PromptContext {
  readonly consentText: string;
  readonly missing: readonly RequiredSlot[];
  readonly slots: IncidentSlots;
  readonly completeSlots?: CompleteIncidentSlots;
  readonly ticketReference?: string;
  /** DTMF mode asks keypad questions where a slot has a keypad answer. */
  readonly inputMode?: "speech" | "dtmf";
}

export function promptText(prompt: Prompt, context: PromptContext): string {
  switch (prompt) {
    case "consent":
      return context.consentText;
    case "ask_employee_id":
      return "Please say or enter your four-digit employee ID.";
    case "retry_employee_id_dtmf":
      return "I could not verify that ID. Please enter your four-digit employee ID on the keypad.";
    case "next_slot":
      return questionFor(context.missing, context.inputMode);
    case "read_back":
      return context.completeSlots === undefined ? "Let me check what I have." : readBack(context.completeSlots);
    case "repeat_please":
      return "Sorry, I did not catch that. Could you say it again?";
    case "switch_to_dtmf":
      return `It is hard to hear you. You can also use the keypad where I ask for numbers. ${questionFor(context.missing, "dtmf")}`;
    case "still_there":
      return "Are you still there?";
    case "confirmation_with_reference":
      return context.ticketReference === undefined
        ? "Your report has been recorded. Thank you."
        : `Your report has been recorded. Your reference is ${context.ticketReference.split("").join(" ")}. Thank you.`;
    case "report_received_ticket_pending":
      return "Your report has been recorded and will be passed on shortly. Thank you.";
    case "connecting_responder":
      return "This sounds serious. I am connecting you to the on-call safety responder now.";
    case "handoff_failed_fallback":
      return "I could not connect you to the responder. They have been alerted and will call you back. Let us continue the report.";
    case "safe_error":
      return "Sorry, something went wrong with this call. Please call again.";
    case "goodbye":
      return "Thank you. Goodbye.";
  }
}
