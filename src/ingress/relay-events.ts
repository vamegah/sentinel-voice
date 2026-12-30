// Mapping from Conversation Relay input, as delivered by the TAC SDK voice channel callbacks, to the
// orchestrator's normalized InboundCallEvent (T-031; contracts/asyncapi/conversation-relay.json, INT-29).
// Pure functions: no I/O. Event IDs for WebSocket input are random, because Conversation Relay messages
// carry no message ID and are not redelivered; callback event IDs are derived from the callback so a
// Twilio retry of the same callback is deduplicated by the orchestrator.
import { createHash } from "node:crypto";
import type { IdPort } from "../ports/id.js";
import type { InboundCallEvent } from "../ports/telephony.js";

/**
 * Conversation Relay prompt messages carry no transcription confidence (INT-29, re-checked 2026-12-29), so every
 * recognized turn is passed on with this fixed value. On live calls the low-confidence path is reached only by the
 * text rule (`isUnclearSpeech` in src/orchestrator/interpret.ts) or an unusable model reading: a text rule, not
 * recognizer confidence (R-21 closed as a provider limitation). Labeled so it is not mistaken for a measured value.
 */
export const UNREPORTED_SPEECH_CONFIDENCE = 1;

/** Longest caller turn passed on. Longer prompts are cut, so a stored redacted segment stays within its limit. */
export const MAX_PROMPT_CHARACTERS = 1000;

const dtmfDigitPattern = /^[0-9*#A-D]$/;
const callSidPattern = /^[A-Za-z0-9]{2,64}$/;

/** True for a call SID that is safe to use as a key (letters and digits only). */
export function isUsableCallSid(value: unknown): value is string {
  return typeof value === "string" && callSidPattern.test(value);
}

function relayEventId(ids: IdPort): string {
  return `cr.${ids.newId()}`;
}

export function connectedEvent(ids: IdPort): InboundCallEvent {
  // Admission (rate limits, concurrency caps) is decided before TwiML is returned (T-037), so a call that
  // reaches the WebSocket was admitted.
  return { eventId: relayEventId(ids), kind: "connected", admitted: true };
}

/** A final prompt. Returns undefined for an empty transcript. */
export function speechEvent(ids: IdPort, transcript: string): InboundCallEvent | undefined {
  const text = transcript.trim().slice(0, MAX_PROMPT_CHARACTERS);
  if (text === "") return undefined;
  return { eventId: relayEventId(ids), kind: "speech", text, confidence: UNREPORTED_SPEECH_CONFIDENCE };
}

/** One keypress (Conversation Relay sends one dtmf message per key). Returns undefined for anything else. */
export function dtmfEvent(ids: IdPort, digit: unknown): InboundCallEvent | undefined {
  if (typeof digit !== "string" || !dtmfDigitPattern.test(digit)) return undefined;
  return { eventId: relayEventId(ids), kind: "dtmf", digits: digit };
}

export function interruptEvent(ids: IdPort): InboundCallEvent {
  return { eventId: relayEventId(ids), kind: "interrupt" };
}

/** No caller input for the no-input period (no-input.ts). Raised by the service; Conversation Relay has no such message. */
export function silenceEvent(ids: IdPort): InboundCallEvent {
  return { eventId: relayEventId(ids), kind: "silence" };
}

/** Partial prompts are small; anything larger is not inspected. */
const MAX_INSPECTED_MESSAGE_BYTES = 16 * 1024;

/**
 * True for a raw Conversation Relay WebSocket message that is a partial prompt (type "prompt", last false),
 * which means the caller is speaking. The TAC SDK drops these without a callback, so the ingress reads them
 * from the socket only for this signal; the transcript itself is not used.
 */
export function isPartialPromptMessage(data: unknown): boolean {
  let text: string;
  if (typeof data === "string") text = data;
  else if (Buffer.isBuffer(data)) text = data.toString("utf8");
  else return false;
  if (Buffer.byteLength(text, "utf8") > MAX_INSPECTED_MESSAGE_BYTES) return false;
  try {
    const message: unknown = JSON.parse(text);
    return typeof message === "object" && message !== null && (message as Record<string, unknown>)["type"] === "prompt" && (message as Record<string, unknown>)["last"] === false;
  } catch {
    return false;
  }
}

/** The end of the Conversation Relay session, from the <Connect action> callback. Same callback, same event ID. */
export function sessionEndedEvent(callback: { callSid: string; sessionId?: string; sessionStatus: string }): InboundCallEvent {
  const digest = createHash("sha256").update(`relay-callback:${callback.callSid}:${callback.sessionId ?? ""}:${callback.sessionStatus}`).digest("hex");
  return { eventId: `cb.${digest.slice(0, 40)}`, kind: "ended" };
}

/**
 * A stable correlation ID for a call (requirements 4.6): the same tenant and call SID give the same ID on
 * every instance, so the WebSocket events and the callback of one call share it. Formatted as a UUID with
 * version 8 (RFC 9562, custom) so it fits the uuid columns.
 */
export function correlationIdFor(tenantId: string, callSid: string): string {
  const hex = createHash("sha256").update(`correlation:${tenantId}:${callSid}`).digest("hex");
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
