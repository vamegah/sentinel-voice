// Shared session store port (T-019a; decisions D-13 and D-16, INT-12, INT-13, INT-27).
// On Vercel, a WebSocket reconnect or the next webhook can reach a different function instance, so no
// call state may live only in instance memory. Every handler loads the call session from this store on
// connect or reconnect and writes it back with a version check. All keys are scoped by tenant.
import type { SeverityLevel } from "../domain/severity.js";
import type { IncidentSlots } from "../domain/slots.js";
import type { CallState } from "../orchestrator/fsm.js";
import type { TenantContext } from "../tenancy/context.js";

/** Everything needed to resume a call on any instance. Must stay JSON-serializable. */
export interface CallSession {
  readonly callRef: string;
  readonly correlationId: string;
  readonly reportId: string;
  readonly fsm: CallState;
  readonly slots: IncidentSlots;
  readonly employeeToken?: string;
  /** Hash of the last employee ID entered, used to lock it after repeated failures. Never the clear ID. */
  readonly lastEmployeeIdHash?: string;
  /** Number of caller turns stored as transcript segments. */
  readonly transcriptSeq: number;
  /** Most severe level the model has proposed during the call (D-02 review flag only; never the level). */
  readonly proposedLevel?: SeverityLevel;
  readonly ticketReference?: string;
  /** Keys of a keypad entry still being typed (T-035; keypad.ts). Never logged; cleared once the entry completes. */
  readonly keypadBuffer?: string;
  readonly startedAt: string;
}

export interface StoredSession {
  readonly session: CallSession;
  /** Increases on every successful write; used for compare-and-set. */
  readonly version: number;
}

export type PutResult = { readonly ok: true; readonly version: number } | { readonly ok: false; readonly reason: "version_conflict" };

export interface SessionStorePort {
  getCall(context: TenantContext, callSid: string): Promise<StoredSession | undefined>;
  /**
   * Writes the session if the stored version equals expectedVersion (0 for a new call). Two instances
   * handling the same call cannot overwrite each other's progress: the second write gets version_conflict.
   */
  putCall(context: TenantContext, callSid: string, session: CallSession, expectedVersion: number, ttlSeconds: number): Promise<PutResult>;
  /** Records an event ID for the call. Returns true the first time, false for a duplicate delivery. */
  markEventProcessed(context: TenantContext, callSid: string, eventId: string, ttlSeconds: number): Promise<boolean>;
  /**
   * Removes an event ID recorded by markEventProcessed, so a redelivery of an event whose handling failed
   * before its session write is processed again (at-least-once on failure; M1 finding F-1).
   */
  clearEventProcessed(context: TenantContext, callSid: string, eventId: string): Promise<void>;
  /** Fixed-window counter for rate limits (D-03, D-14). Returns the count after incrementing. */
  incrementCounter(context: TenantContext, key: string, windowSeconds: number): Promise<number>;
  /**
   * Takes one of `limit` slots under `key` for `holder` (T-037 concurrency cap). Returns true if the holder
   * has or gets a slot, false when all slots are taken. A slot expires after ttlSeconds, so a call whose end
   * is never reported cannot hold it forever. Taking a slot the holder already has refreshes its expiry.
   */
  acquireSlot(context: TenantContext, key: string, holder: string, limit: number, ttlSeconds: number): Promise<boolean>;
  /** Gives the holder's slot back. Does nothing if it has none. */
  releaseSlot(context: TenantContext, key: string, holder: string): Promise<void>;
  /** Sets a flag that expires after ttlSeconds, for example an employee ID lock (D-03: 15 minutes). */
  setFlag(context: TenantContext, key: string, ttlSeconds: number): Promise<void>;
  hasFlag(context: TenantContext, key: string): Promise<boolean>;
}
