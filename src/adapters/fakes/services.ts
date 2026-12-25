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
