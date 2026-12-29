// Conversation Relay settings per tenant (T-032; requirements 4.1 barge-in and DTMF fallback; design
// "Conversation Relay attributes are set per tenant"; INT-06, INT-12, INT-31).
//
// Attribute rules from https://www.twilio.com/docs/voice/twiml/connect/conversationrelay (read 2026-12-26):
// - interruptible: none, dtmf, speech or any. interruptSensitivity: high, medium or low.
// - turnMinSilence: integer ms from 100 to 2000, and it applies only when turnDetection is true.
// - speechTimeout: integer ms from 600 to 5000 (or auto), and at least 300 ms more than turnMinSilence.
// - dtmfDetection: send keypresses over the WebSocket. ignoreBackchannel: short "uh-huh" does not interrupt.
// - reportInputDuringAgentSpeech: none (default since May 2025), dtmf, speech or any.
// - applicationReconnect: buffer and replay events on a new socket after a drop; otherwise a drop fails the call.
// - partialPrompts: also send unfinalized prompts, marked last=false (read 2026-12-27, INT-41).
// TAC SDK 2.8.0 has typed fields for some of these; the rest go through its `extra` map, which it writes
// onto <ConversationRelay> as-is and refuses when a key shadows a typed field.
import type { VoiceTwiMLOptionsConversationRelay } from "twilio-agent-connect";
import { ValidationError } from "../errors/index.js";
import type { TenantConfig } from "../tenancy/config.js";

export const TURN_MIN_SILENCE_MS = { min: 100, max: 2000 } as const;
export const SPEECH_TIMEOUT_MS = { min: 600, max: 5000 } as const;
/** Docs: speechTimeout must be at least this much longer than turnMinSilence. */
export const SPEECH_TIMEOUT_MARGIN_MS = 300;
/** Bounds of the per-call cap (D-14: 5 minutes on the demo number; SENTINEL_MAX_CALL_SECONDS). */
export const MAX_CALL_SECONDS = { min: 30, max: 300 } as const;

const sensitivities = ["high", "medium", "low"] as const;

export interface RelaySettings {
  readonly interruptSensitivity: (typeof sensitivities)[number];
  readonly turnMinSilenceMs: number;
  readonly speechTimeoutMs: number;
  readonly ignoreBackchannel: boolean;
  readonly dtmfDetection: true;
  readonly maxCallSeconds: number;
}

function isIntegerIn(value: unknown, bounds: { readonly min: number; readonly max: number }): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= bounds.min && value <= bounds.max;
}

/**
 * Validates a tenant's relay settings and the call cap, and derives speechTimeout. Throws ValidationError
 * naming every failing field. Tenant configs are already checked by parseTenantConfig; this check repeats
 * the Twilio ranges at the point the TwiML is built, so a config built another way cannot pass bad values.
 */
export function relaySettingsFor(relay: TenantConfig["relay"], maxCallSeconds: number): RelaySettings {
  const failing: string[] = [];
  if (!(sensitivities as readonly unknown[]).includes(relay.interrupt_sensitivity)) failing.push("relay.interrupt_sensitivity");
  if (!isIntegerIn(relay.turn_min_silence_ms, TURN_MIN_SILENCE_MS)) failing.push("relay.turn_min_silence_ms");
  if (typeof relay.ignore_backchannel !== "boolean") failing.push("relay.ignore_backchannel");
  if ((relay.dtmf_detection as unknown) !== true) failing.push("relay.dtmf_detection");
  if (!isIntegerIn(maxCallSeconds, MAX_CALL_SECONDS)) failing.push("maxCallSeconds");
  if (failing.length > 0) throw new ValidationError("relay settings", failing);
  const speechTimeoutMs = Math.max(SPEECH_TIMEOUT_MS.min, relay.turn_min_silence_ms + SPEECH_TIMEOUT_MARGIN_MS);
  return {
    interruptSensitivity: relay.interrupt_sensitivity,
    turnMinSilenceMs: relay.turn_min_silence_ms,
    speechTimeoutMs,
    ignoreBackchannel: relay.ignore_backchannel,
    dtmfDetection: true,
    maxCallSeconds,
  };
}

/** The <ConversationRelay> options for a tenant's calls, in the TAC SDK's TwiML options shape. */
export function relayTwimlOptions(settings: RelaySettings, call: { welcomeGreeting: string; actionUrl: string }): VoiceTwiMLOptionsConversationRelay {
  return {
    welcomeGreeting: call.welcomeGreeting,
    actionUrl: call.actionUrl,
    // Barge-in: caller speech or a keypress stops the agent mid-sentence (requirements 4.1).
    interruptible: "any",
    interruptSensitivity: settings.interruptSensitivity,
    ignoreBackchannel: settings.ignoreBackchannel,
    // Keypad fallback: keypresses reach the service, also while a prompt is still playing.
    dtmfDetection: settings.dtmfDetection,
    reportInputDuringAgentSpeech: "dtmf",
    // Unfinalized prompts (last=false) show that the caller is speaking, which stops the no-input timer
    // (no-input.ts, INT-41). Only final prompts are used as caller turns.
    partialPrompts: true,
    speechTimeout: settings.speechTimeoutMs,
    extra: {
      turnDetection: true,
      turnMinSilence: settings.turnMinSilenceMs,
      applicationReconnect: true,
    },
  };
}

/** Spoken when a call reaches the cap. Fixed English text (OQ-18), never model output. */
export const CALL_TIME_LIMIT_TEXT = "This call has reached its time limit. Please call again to finish your report. Goodbye.";
