// Provider ports used by the orchestrator (T-019; design Components and Interfaces "Ports").
// Each port has a real adapter (later milestones) and a deterministic fake in src/adapters/fakes/.
// Every method takes the TenantContext first: no provider call happens without a verified tenant.
import type { RedactedText } from "../domain/redact.js";
import type { SeverityLevel } from "../domain/severity.js";
import type { IncidentSlots } from "../domain/slots.js";
import type { TenantContext } from "../tenancy/context.js";

// ---- Identity (requirements 4.2) ----
export type IdentityResult = { readonly matched: true; readonly employeeToken: string } | { readonly matched: false };

export interface IdentityPort {
  /** Checks a 4-digit employee ID against the tenant directory. Never returns names to the caller. */
  verify(context: TenantContext, employeeId: string): Promise<IdentityResult>;
  /** Display names in the tenant directory, used only to build the transcript redactor (T-017). */
  directoryNames(context: TenantContext): Promise<readonly string[]>;
}

// ---- LLM (requirements 5) ----
export interface LlmRequest {
  /** Redacted caller turn. */
  readonly turn: string;
  /** Required slots still missing, so the model knows what to ask next. */
  readonly missingSlots: readonly string[];
  /** Tool names the model may call in this state (the allowlist; T-024). */
  readonly allowedTools: readonly string[];
}

/** Everything in a response is untrusted and is schema-validated before use (steering rule 30). */
export interface LlmResponse {
  readonly toolCalls: readonly unknown[];
  readonly text?: unknown;
}

export interface LlmPort {
  propose(context: TenantContext, request: LlmRequest): Promise<LlmResponse>;
}

// ---- Ticketing (requirements 4.4; contracts/schemas/ticket-webhook.schema.json) ----
export interface TicketResult {
  readonly status: "acked";
  readonly reference: string;
}

export interface TicketPort {
  /** Creates a ticket. Repeating a call with the same idempotency key must not create a second ticket. */
  create(context: TenantContext, payload: Readonly<Record<string, unknown>>, idempotencyKey: string): Promise<TicketResult>;
}

// ---- Ticket ledger (T-042; tables tickets and ticket_attempts) ----
export type TicketStatus = "pending" | "acked" | "retrying" | "dead";
export interface LedgerTicket {
  readonly reportId: string;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: TicketStatus;
  readonly attempts: number;
  readonly reference?: string;
}
export interface TicketLedgerPort {
  /** Stores the ticket as pending before its first send, or returns the stored one (same idempotency key). */
  begin(context: TenantContext, ticket: { reportId: string; idempotencyKey: string; payload: Readonly<Record<string, unknown>>; at: Date }): Promise<LedgerTicket>;
  /**
   * Records attempt number `attempt` and moves the ticket to acked (with its reference), retrying (with the
   * next attempt time) or dead.
   */
  recordAttempt(
    context: TenantContext,
    result: { idempotencyKey: string; attempt: number; outcome: "acked" | "timeout" | "error"; at: Date; reference?: string; nextAttemptAt?: Date },
  ): Promise<void>;
  /**
   * Claims up to `limit` tickets that are due, so no other worker takes them for leaseSeconds: retrying tickets
   * whose next attempt time has passed, and pending tickets never sent that are at least `pendingStaleSeconds`
   * old (threat-model F-21; default TICKET_PENDING_STALE_SECONDS).
   */
  claimDue(context: TenantContext, at: Date, limit: number, leaseSeconds: number, pendingStaleSeconds?: number): Promise<readonly LedgerTicket[]>;
}

// ---- Audit (requirements 4.4; contracts/schemas/audit-event.schema.json) ----
export interface AuditAppend {
  readonly callId?: string;
  readonly eventType: string;
  readonly eventKey: string;
  readonly actor: string;
  readonly payload: Readonly<Record<string, string | number | boolean>>;
}

export interface AuditRecordRef {
  readonly seq: number;
  readonly hash: string;
}

export type AuditVerifyResult = { readonly valid: true; readonly records: number } | { readonly valid: false; readonly brokenAtSeq: number };

export interface AuditPort {
  /** Appends one event. Appending the same (callId, eventType, eventKey) again returns the existing record. */
  append(context: TenantContext, event: AuditAppend): Promise<AuditRecordRef>;
  verify(context: TenantContext): Promise<AuditVerifyResult>;
}

// ---- Responder notification (requirements 3 "Priya", D-01) ----
export interface ResponderNotice {
  readonly reportId: string;
  readonly correlationId: string;
  readonly severityLevel: SeverityLevel;
  readonly reasonCode: "critical_incident" | "handoff_failed" | "ticket_failed";
}

export interface NotifierPort {
  notifyResponder(context: TenantContext, notice: ResponderNotice): Promise<void>;
}

// ---- Call records (calls table; implemented by src/persistence/orchestrator-stores.ts, T-031 / M1 finding F-2) ----
export interface CallRecordPort {
  /**
   * Records the start of a call and returns the call ID to use for it: proposedCallId for a new call, or the
   * ID already stored for this call SID (for example when the first event of a call is retried after a failure).
   * Reports and transcript segments reference this ID.
   */
  startCall(context: TenantContext, call: { proposedCallId: string; callSid: string; startedAt: Date }): Promise<string>;
  /** Records the terminal state of a call. */
  finishCall(context: TenantContext, callId: string, finalState: string, endedAt: Date): Promise<void>;
}

// ---- Report and transcript storage (implemented by src/persistence/orchestrator-stores.ts) ----
export interface StoredReport {
  readonly reportId: string;
  readonly callId: string;
  readonly version: number;
  readonly slots: IncidentSlots;
  readonly severityLevel: SeverityLevel | null;
  readonly matrixVersion: string | null;
  readonly reviewFlag: boolean;
}

export interface ReportStorePort {
  saveReport(context: TenantContext, report: StoredReport, at: Date): Promise<void>;
}

export interface TranscriptStorePort {
  /** Accepts only RedactedText (T-017). */
  appendSegment(context: TenantContext, segment: { callId: string; seq: number; text: RedactedText; at: Date; expiresAt: Date }): Promise<void>;
}
