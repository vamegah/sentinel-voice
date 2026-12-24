// Deterministic idempotency keys (T-021; design Error Handling). Pure.
import { createHash } from "node:crypto";

function sha256(parts: readonly string[]): string {
  // Length-prefixed parts, so different splits of the same characters can never collide.
  const encoded = parts.map((part) => `${String(part.length)}:${part}`).join("|");
  return createHash("sha256").update(encoded).digest("hex");
}

/** Ticket key: SHA-256 of (tenant, call SID, report version), as in contracts/schemas/ticket-webhook.schema.json. */
export function ticketIdempotencyKey(tenantId: string, callSid: string, reportVersion: number): string {
  if (!Number.isInteger(reportVersion) || reportVersion < 1) throw new RangeError("reportVersion must be a positive integer");
  return sha256(["ticket", tenantId, callSid, String(reportVersion)]);
}

/** Inbound event key: SHA-256 of (call SID, event ID), so raw Twilio identifiers are not stored as keys. */
export function inboundEventKey(callSid: string, eventId: string): string {
  return sha256(["event", callSid, eventId]);
}
