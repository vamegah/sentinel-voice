// Deterministic fakes for the provider ports (T-019; design Testing Strategy). No network, no clock reads,
// no randomness. All data is synthetic. Each fake records calls so tests can assert on them, and accepts
// a FaultPlan to inject timeouts and errors.
import { createHash } from "node:crypto";
import type {
  AuditAppend,
  AuditPort,
  AuditRecordRef,
  AuditVerifyResult,
  CallRecordPort,
  IdentityPort,
  LedgerTicket,
  TicketLedgerPort,
  TicketStatus,
  IdentityResult,
  LlmPort,
  LlmRequest,
  LlmResponse,
  NotifierPort,
  ReportStorePort,
  ResponderNotice,
  StoredReport,
  TicketPort,
  TicketResult,
  TranscriptStorePort,
} from "../../ports/services.js";
import type { RedactedText } from "../../domain/redact.js";
import type { OutboundAction, TelephonyOutputPort } from "../../ports/telephony.js";
import type { TenantContext } from "../../tenancy/context.js";
import { TICKET_PENDING_STALE_SECONDS } from "../../domain/ticket-retry.js";
import { FaultPlan } from "./faults.js";

// ---- Identity ----
export interface FakeEmployee {
  readonly employeeId: string;
  readonly employeeToken: string;
  readonly displayName: string;
}

export class FakeIdentity implements IdentityPort {
  readonly calls: { tenantId: string; employeeId: string }[] = [];

  constructor(
    private readonly directory: Readonly<Record<string, readonly FakeEmployee[]>>,
    readonly faults = new FaultPlan(),
  ) {}

  verify(context: TenantContext, employeeId: string): Promise<IdentityResult> {
    this.calls.push({ tenantId: context.tenantId, employeeId });
    try {
      this.faults.apply("verify", "identity");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    const match = (this.directory[context.tenantId] ?? []).find((employee) => employee.employeeId === employeeId);
    return Promise.resolve(match === undefined ? { matched: false } : { matched: true, employeeToken: match.employeeToken });
  }

  directoryNames(context: TenantContext): Promise<readonly string[]> {
    return Promise.resolve((this.directory[context.tenantId] ?? []).map((employee) => employee.displayName));
  }
}

// ---- LLM ----
/** Scripted LLM: returns canned responses in order. Responses may be deliberately malformed. */
export class ScriptedLlm implements LlmPort {
  readonly requests: { tenantId: string; request: LlmRequest }[] = [];
  private index = 0;

  constructor(
    private readonly responses: readonly LlmResponse[],
    readonly faults = new FaultPlan(),
  ) {}

  propose(context: TenantContext, request: LlmRequest): Promise<LlmResponse> {
    this.requests.push({ tenantId: context.tenantId, request });
    try {
      this.faults.apply("propose", "llm");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    const response = this.responses[this.index];
    this.index += 1;
    return Promise.resolve(response ?? { toolCalls: [], text: "" });
  }
}

// ---- Ticketing ----
/** Records tickets and honors idempotency keys like a well-behaved receiver. */
export class FakeTicketing implements TicketPort {
  readonly created: { tenantId: string; idempotencyKey: string; payload: Readonly<Record<string, unknown>>; reference: string }[] = [];
  /** Every attempt, including retries and duplicates. */
  attempts = 0;

  constructor(readonly faults = new FaultPlan()) {}

  create(context: TenantContext, payload: Readonly<Record<string, unknown>>, idempotencyKey: string): Promise<TicketResult> {
    this.attempts += 1;
    try {
      this.faults.apply("create", "ticketing");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    const existing = this.created.find((ticket) => ticket.tenantId === context.tenantId && ticket.idempotencyKey === idempotencyKey);
    if (existing !== undefined) return Promise.resolve({ status: "acked", reference: existing.reference });
    const reference = `DEMO-${String(this.created.length + 1).padStart(4, "0")}`;
    this.created.push({ tenantId: context.tenantId, idempotencyKey, payload, reference });
    return Promise.resolve({ status: "acked", reference });
  }
}

// ---- Audit ----
interface FakeAuditRecord {
  readonly seq: number;
  readonly tenantId: string;
  readonly event: AuditAppend;
  prevHash: string;
  hash: string;
}

/**
 * In-memory hash-chained audit log per tenant. Uses SHA-256 over a simple canonical form; the real store
 * with the contract's canonical JSON is T-022. tamper() lets tests break the chain on purpose.
 */
export class FakeAudit implements AuditPort {
  private readonly records: FakeAuditRecord[] = [];

  constructor(readonly faults = new FaultPlan()) {}

  append(context: TenantContext, event: AuditAppend): Promise<AuditRecordRef> {
    try {
      this.faults.apply("append", "audit");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    const existing = this.records.find(
      (record) =>
        record.tenantId === context.tenantId &&
        record.event.callId === event.callId &&
        record.event.eventType === event.eventType &&
        record.event.eventKey === event.eventKey,
    );
    if (existing !== undefined) return Promise.resolve({ seq: existing.seq, hash: existing.hash });
    const chain = this.recordsFor(context.tenantId);
    const prevHash = chain.at(-1)?.hash ?? "0".repeat(64);
    const seq = chain.length + 1;
    const record: FakeAuditRecord = { seq, tenantId: context.tenantId, event, prevHash, hash: FakeAudit.hashOf(seq, context.tenantId, event, prevHash) };
    this.records.push(record);
    return Promise.resolve({ seq, hash: record.hash });
  }

  verify(context: TenantContext): Promise<AuditVerifyResult> {
    let prevHash = "0".repeat(64);
    const chain = this.recordsFor(context.tenantId);
    for (const record of chain) {
      if (record.prevHash !== prevHash || record.hash !== FakeAudit.hashOf(record.seq, record.tenantId, record.event, record.prevHash)) {
        return Promise.resolve({ valid: false, brokenAtSeq: record.seq });
      }
      prevHash = record.hash;
    }
    return Promise.resolve({ valid: true, records: chain.length });
  }

  /** Copies of one tenant's records, for assertions (test helper). */
  snapshot(tenantId: string): FakeAuditRecord[] {
    return this.recordsFor(tenantId).map((record) => JSON.parse(JSON.stringify(record)) as FakeAuditRecord);
  }
  /** Event types for one tenant, in order (test helper). */

  eventTypes(tenantId: string): string[] {
    return this.recordsFor(tenantId).map((record) => record.event.eventType);
  }

  /** Test helper: changes a stored payload without updating the hash. */
  tamper(tenantId: string, seq: number, payload: Readonly<Record<string, string | number | boolean>>): void {
    const record = this.recordsFor(tenantId).find((candidate) => candidate.seq === seq);
    if (record === undefined) throw new RangeError("no such record");
    const index = this.records.indexOf(record);
    this.records[index] = { ...record, event: { ...record.event, payload } };
  }

  private recordsFor(tenantId: string): FakeAuditRecord[] {
    return this.records.filter((record) => record.tenantId === tenantId);
  }

  private static hashOf(seq: number, tenantId: string, event: AuditAppend, prevHash: string): string {
    const payload = Object.keys(event.payload)
      .sort()
      .map((key) => [key, event.payload[key]]);
    const canonical = JSON.stringify([seq, tenantId, event.callId ?? null, event.eventType, event.eventKey, event.actor, payload, prevHash]);
    return createHash("sha256").update(canonical).digest("hex");
  }
}

// ---- Notifier ----
export class FakeNotifier implements NotifierPort {
  readonly notices: { tenantId: string; notice: ResponderNotice }[] = [];

  constructor(readonly faults = new FaultPlan()) {}

  notifyResponder(context: TenantContext, notice: ResponderNotice): Promise<void> {
    try {
      this.faults.apply("notify", "notifier");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    this.notices.push({ tenantId: context.tenantId, notice });
    return Promise.resolve();
  }
}

// ---- Ticket ledger ----
interface FakeLedgerRow {
  ticket: LedgerTicket;
  nextAttemptAt?: number;
  /** When the ticket was stored (epoch ms), for claiming stale pending tickets (F-21). */
  createdAt: number;
}
export class FakeTicketLedger implements TicketLedgerPort {
  readonly rows = new Map<string, FakeLedgerRow>();
  readonly attempts: { tenantId: string; idempotencyKey: string; attempt: number; outcome: string }[] = [];

  begin(context: TenantContext, ticket: { reportId: string; idempotencyKey: string; payload: Readonly<Record<string, unknown>>; at: Date }): Promise<LedgerTicket> {
    const key = `${context.tenantId}|${ticket.idempotencyKey}`;
    const existing = this.rows.get(key);
    if (existing !== undefined) return Promise.resolve(existing.ticket);
    const stored: LedgerTicket = { reportId: ticket.reportId, idempotencyKey: ticket.idempotencyKey, payload: JSON.parse(JSON.stringify(ticket.payload)) as Record<string, unknown>, status: "pending", attempts: 0 };
    this.rows.set(key, { ticket: stored, createdAt: ticket.at.getTime() });
    return Promise.resolve(stored);
  }

  recordAttempt(
    context: TenantContext,
    result: { idempotencyKey: string; attempt: number; outcome: "acked" | "timeout" | "error"; reference?: string; nextAttemptAt?: Date },
  ): Promise<void> {
    const key = `${context.tenantId}|${result.idempotencyKey}`;
    const row = this.rows.get(key);
    if (row === undefined) return Promise.reject(new RangeError("no such ticket"));
    if (this.attempts.some((entry) => entry.tenantId === context.tenantId && entry.idempotencyKey === result.idempotencyKey && entry.attempt === result.attempt)) {
      return Promise.reject(new RangeError("attempt already recorded"));
    }
    this.attempts.push({ tenantId: context.tenantId, idempotencyKey: result.idempotencyKey, attempt: result.attempt, outcome: result.outcome });
    const status: TicketStatus = result.outcome === "acked" ? "acked" : result.nextAttemptAt === undefined ? "dead" : "retrying";
    row.ticket = { ...row.ticket, status, attempts: result.attempt, ...(result.reference === undefined ? {} : { reference: result.reference }) };
    if (status === "retrying" && result.nextAttemptAt !== undefined) row.nextAttemptAt = result.nextAttemptAt.getTime();
    else delete row.nextAttemptAt;
    return Promise.resolve();
  }

  claimDue(context: TenantContext, at: Date, limit: number, leaseSeconds: number, pendingStaleSeconds: number = TICKET_PENDING_STALE_SECONDS): Promise<readonly LedgerTicket[]> {
    const due: LedgerTicket[] = [];
    for (const [key, row] of this.rows) {
      if (!key.startsWith(`${context.tenantId}|`)) continue;
      // Same rule as the PostgreSQL store: retrying and due, or pending (never sent) and stale (F-21).
      const dueAt =
        row.ticket.status === "retrying" ? row.nextAttemptAt : row.ticket.status === "pending" ? (row.nextAttemptAt ?? row.createdAt + pendingStaleSeconds * 1000) : undefined;
      if (dueAt === undefined || dueAt > at.getTime()) continue;
      if (due.length >= limit) break;
      row.nextAttemptAt = at.getTime() + leaseSeconds * 1000;
      due.push(row.ticket);
    }
    return Promise.resolve(due);
  }

  statusOf(tenantId: string, idempotencyKey: string): TicketStatus | undefined {
    return this.rows.get(`${tenantId}|${idempotencyKey}`)?.ticket.status;
  }
}

// ---- Call records ----
export interface FakeCallRecord {
  readonly tenantId: string;
  readonly callId: string;
  readonly callSid: string;
  readonly startedAt: string;
  finalState?: string;
  endedAt?: string;
}

export class FakeCallRecords implements CallRecordPort {
  readonly records: FakeCallRecord[] = [];

  constructor(readonly faults = new FaultPlan()) {}

  startCall(context: TenantContext, call: { proposedCallId: string; callSid: string; startedAt: Date }): Promise<string> {
    try {
      this.faults.apply("start", "calls");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    const existing = this.records.find((record) => record.tenantId === context.tenantId && record.callSid === call.callSid);
    if (existing !== undefined) return Promise.resolve(existing.callId);
    this.records.push({ tenantId: context.tenantId, callId: call.proposedCallId, callSid: call.callSid, startedAt: call.startedAt.toISOString() });
    return Promise.resolve(call.proposedCallId);
  }

  finishCall(context: TenantContext, callId: string, finalState: string, endedAt: Date): Promise<void> {
    try {
      this.faults.apply("finish", "calls");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    const record = this.records.find((entry) => entry.tenantId === context.tenantId && entry.callId === callId);
    if (record !== undefined) {
      record.finalState = finalState;
      record.endedAt = endedAt.toISOString();
    }
    return Promise.resolve();
  }
}

// ---- Reports and transcripts ----
export class FakeReportStore implements ReportStorePort {
  readonly saved: { tenantId: string; report: StoredReport }[] = [];

  constructor(readonly faults = new FaultPlan()) {}

  saveReport(context: TenantContext, report: StoredReport): Promise<void> {
    try {
      this.faults.apply("save", "reports");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    this.saved.push({ tenantId: context.tenantId, report: JSON.parse(JSON.stringify(report)) as StoredReport });
    return Promise.resolve();
  }

  latest(reportId: string): StoredReport | undefined {
    return this.saved.filter((entry) => entry.report.reportId === reportId).at(-1)?.report;
  }
}

export class FakeTranscriptStore implements TranscriptStorePort {
  readonly segments: { tenantId: string; callId: string; seq: number; text: RedactedText }[] = [];

  appendSegment(context: TenantContext, segment: { callId: string; seq: number; text: RedactedText }): Promise<void> {
    this.segments.push({ tenantId: context.tenantId, callId: segment.callId, seq: segment.seq, text: segment.text });
    return Promise.resolve();
  }
}

// ---- Telephony output ----
export class FakeTelephony implements TelephonyOutputPort {
  readonly sent: { callRef: string; action: OutboundAction }[] = [];

  constructor(readonly faults = new FaultPlan()) {}

  send(callRef: string, action: OutboundAction): Promise<void> {
    try {
      this.faults.apply("send", "telephony");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("fault"));
    }
    this.sent.push({ callRef, action });
    return Promise.resolve();
  }
}
