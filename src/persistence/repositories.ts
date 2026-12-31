// Tenant-scoped repositories (T-020). Every method takes a TenantContext first (enforced by
// defineRepository) and runs inside TenantDatabase.withTenant, so the database applies row-level security.
// Queries also filter by tenant_id explicitly, as a second layer next to RLS.
import { createHash } from "node:crypto";
import type { RedactedText } from "../domain/redact.js";
import type { SeverityLevel } from "../domain/severity.js";
import type { IncidentSlots } from "../domain/slots.js";
import { TICKET_PENDING_STALE_SECONDS } from "../domain/ticket-retry.js";
import type { LedgerTicket, TicketStatus } from "../ports/services.js";
import { defineRepository, type TenantContext } from "../tenancy/context.js";
import type { TenantDatabase } from "./db.js";

/** SHA-256 of a Twilio call SID, so the raw identifier is not stored with call data. */
export function hashCallSid(callSid: string): string {
  return createHash("sha256").update(`call-sid:${callSid}`).digest("hex");
}

export interface CallRow {
  readonly callId: string;
  readonly correlationId: string;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly finalState: string | null;
}

export interface ReportRow {
  readonly reportId: string;
  readonly callId: string;
  readonly version: number;
  readonly slots: IncidentSlots;
  readonly severityLevel: SeverityLevel | null;
  readonly matrixVersion: string | null;
  readonly reviewFlag: boolean;
}

interface TicketDbRow {
  report_id: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  reference: string | null;
}
const ticketColumns = "report_id, idempotency_key, payload, status, attempts, reference";

function toLedgerTicket(row: TicketDbRow): LedgerTicket {
  const status = (["pending", "acked", "retrying", "dead"].includes(row.status) ? row.status : "pending") as TicketStatus;
  return {
    reportId: row.report_id,
    idempotencyKey: row.idempotency_key,
    payload: row.payload,
    status,
    attempts: row.attempts,
    ...(row.reference === null ? {} : { reference: row.reference }),
  };
}

export interface NoticeRow {
  readonly noticeId: string;
  readonly reportId: string;
  readonly correlationId: string;
  readonly reasonCode: "critical_incident" | "handoff_failed" | "ticket_failed";
  readonly severityLevel: SeverityLevel;
  readonly deliveryStatus: "recorded" | "delivered" | "failed" | "not_configured";
  readonly createdAt: Date;
}

export function createRepositories(database: TenantDatabase) {
  const calls = defineRepository({
    create: (context: TenantContext, call: { callId: string; callSid: string; startedAt: Date }) =>
      database.withTenant(context, async (client) => {
        await client.query(
          "INSERT INTO calls (tenant_id, call_id, call_sid_hash, correlation_id, started_at) VALUES ($1, $2, $3, $4, $5)",
          [context.tenantId, call.callId, hashCallSid(call.callSid), context.correlationId, call.startedAt],
        );
      }),
    /** Inserts the call, or returns the call ID already stored for this call SID. */
    startOrGet: (context: TenantContext, call: { callId: string; callSid: string; startedAt: Date }) =>
      database.withTenant(context, async (client) => {
        const sidHash = hashCallSid(call.callSid);
        const inserted = await client.query<{ call_id: string }>(
          `INSERT INTO calls (tenant_id, call_id, call_sid_hash, correlation_id, started_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, call_sid_hash) DO NOTHING RETURNING call_id`,
          [context.tenantId, call.callId, sidHash, context.correlationId, call.startedAt],
        );
        const insertedRow = inserted.rows[0];
        if (insertedRow !== undefined) return insertedRow.call_id;
        const existing = await client.query<{ call_id: string }>("SELECT call_id FROM calls WHERE tenant_id = $1 AND call_sid_hash = $2", [
          context.tenantId,
          sidHash,
        ]);
        const existingRow = existing.rows[0];
        if (existingRow === undefined) throw new Error("call row missing after conflict");
        return existingRow.call_id;
      }),
    get: (context: TenantContext, callId: string) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<{ call_id: string; correlation_id: string; started_at: Date; ended_at: Date | null; final_state: string | null }>(
          "SELECT call_id, correlation_id, started_at, ended_at, final_state FROM calls WHERE tenant_id = $1 AND call_id = $2",
          [context.tenantId, callId],
        );
        const row = result.rows[0];
        return row === undefined
          ? undefined
          : ({ callId: row.call_id, correlationId: row.correlation_id, startedAt: row.started_at, endedAt: row.ended_at, finalState: row.final_state } satisfies CallRow);
      }),
    finish: (context: TenantContext, callId: string, finalState: string, endedAt: Date) =>
      database.withTenant(context, async (client) => {
        const result = await client.query("UPDATE calls SET ended_at = $3, final_state = $4 WHERE tenant_id = $1 AND call_id = $2", [
          context.tenantId,
          callId,
          endedAt,
          finalState,
        ]);
        return result.rowCount === 1;
      }),
  });

  const reports = defineRepository({
    save: (context: TenantContext, report: ReportRow, at: Date) =>
      database.withTenant(context, async (client) => {
        await client.query(
          `INSERT INTO reports (tenant_id, report_id, call_id, version, slots, severity_level, matrix_version, review_flag, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
           ON CONFLICT (tenant_id, report_id) DO UPDATE SET version = EXCLUDED.version, slots = EXCLUDED.slots,
             severity_level = EXCLUDED.severity_level, matrix_version = EXCLUDED.matrix_version,
             review_flag = EXCLUDED.review_flag, updated_at = EXCLUDED.updated_at
           WHERE reports.version < EXCLUDED.version`,
          [
            context.tenantId,
            report.reportId,
            report.callId,
            report.version,
            JSON.stringify(report.slots),
            report.severityLevel,
            report.matrixVersion,
            report.reviewFlag,
            at,
          ],
        );
      }),
    get: (context: TenantContext, reportId: string) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<{
          report_id: string;
          call_id: string;
          version: number;
          slots: IncidentSlots;
          severity_level: SeverityLevel | null;
          matrix_version: string | null;
          review_flag: boolean;
        }>(
          "SELECT report_id, call_id, version, slots, severity_level, matrix_version, review_flag FROM reports WHERE tenant_id = $1 AND report_id = $2",
          [context.tenantId, reportId],
        );
        const row = result.rows[0];
        return row === undefined
          ? undefined
          : ({
              reportId: row.report_id,
              callId: row.call_id,
              version: row.version,
              slots: row.slots,
              severityLevel: row.severity_level,
              matrixVersion: row.matrix_version,
              reviewFlag: row.review_flag,
            } satisfies ReportRow);
      }),
  });

  const transcripts = defineRepository({
    /** Accepts only RedactedText (T-017): unredacted text cannot be stored. */
    append: (context: TenantContext, segment: { callId: string; seq: number; text: RedactedText; at: Date; expiresAt: Date }) =>
      database.withTenant(context, async (client) => {
        await client.query(
          "INSERT INTO transcript_segments (tenant_id, call_id, seq, text, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
          [context.tenantId, segment.callId, segment.seq, segment.text, segment.at, segment.expiresAt],
        );
      }),
    list: (context: TenantContext, callId: string) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<{ seq: number; text: string }>(
          "SELECT seq, text FROM transcript_segments WHERE tenant_id = $1 AND call_id = $2 ORDER BY seq",
          [context.tenantId, callId],
        );
        return result.rows.map((row) => ({ seq: row.seq, text: row.text as RedactedText }));
      }),
  });

  const employees = defineRepository({
    /** The employee token for an active employee with this ID hash, or undefined. */
    tokenForIdHash: (context: TenantContext, idHash: string) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<{ employee_token: string }>(
          "SELECT employee_token FROM employees WHERE tenant_id = $1 AND employee_id_hash = $2 AND active",
          [context.tenantId, idHash],
        );
        return result.rows[0]?.employee_token;
      }),
    /** Display names in the tenant directory, used only to build the transcript redactor (T-017). */
    displayNames: (context: TenantContext) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<{ value: string }>("SELECT value FROM personal_data_map WHERE tenant_id = $1 AND kind = 'display_name'", [
          context.tenantId,
        ]);
        return result.rows.map((row) => row.value);
      }),
  });

  const tickets = defineRepository({
    /** Stores the ticket as pending before its first send, or returns the stored one. */
    begin: (context: TenantContext, ticket: { reportId: string; idempotencyKey: string; payload: Readonly<Record<string, unknown>>; at: Date }) =>
      database.withTenant(context, async (client) => {
        await client.query(
          `INSERT INTO tickets (tenant_id, report_id, idempotency_key, status, payload, attempts, created_at, updated_at)
           VALUES ($1, $2, $3, 'pending', $4, 0, $5, $5) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
          [context.tenantId, ticket.reportId, ticket.idempotencyKey, JSON.stringify(ticket.payload), ticket.at],
        );
        const result = await client.query<TicketDbRow>(`SELECT ${ticketColumns} FROM tickets WHERE tenant_id = $1 AND idempotency_key = $2`, [
          context.tenantId,
          ticket.idempotencyKey,
        ]);
        const row = result.rows[0];
        if (row === undefined) throw new Error("ticket row missing after insert");
        return toLedgerTicket(row);
      }),
    recordAttempt: (
      context: TenantContext,
      result: { idempotencyKey: string; attempt: number; outcome: "acked" | "timeout" | "error"; at: Date; reference?: string; nextAttemptAt?: Date },
    ) =>
      database.withTenant(context, async (client) => {
        await client.query("INSERT INTO ticket_attempts (tenant_id, idempotency_key, attempt, outcome, attempted_at) VALUES ($1, $2, $3, $4, $5)", [
          context.tenantId,
          result.idempotencyKey,
          result.attempt,
          result.outcome,
          result.at,
        ]);
        const status = result.outcome === "acked" ? "acked" : result.nextAttemptAt === undefined ? "dead" : "retrying";
        await client.query(
          `UPDATE tickets SET status = $3, attempts = $4, reference = COALESCE($5, reference), next_attempt_at = $6, updated_at = $7
           WHERE tenant_id = $1 AND idempotency_key = $2`,
          [context.tenantId, result.idempotencyKey, status, result.attempt, result.reference ?? null, status === "retrying" ? (result.nextAttemptAt ?? null) : null, result.at],
        );
      }),
    /**
     * Claims due tickets with a lease; SKIP LOCKED keeps two workers from taking the same one. Due means retrying
     * with its next attempt time passed, or pending (never sent) and older than pendingStaleSeconds (F-21). A
     * claimed pending ticket gets the lease in next_attempt_at, so it is not claimed again until the lease ends.
     */
    claimDue: (context: TenantContext, at: Date, limit: number, leaseSeconds: number, pendingStaleSeconds: number = TICKET_PENDING_STALE_SECONDS) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<TicketDbRow>(
          `UPDATE tickets SET next_attempt_at = $2::timestamptz + make_interval(secs => $4)
           WHERE tenant_id = $1 AND idempotency_key IN (
             SELECT idempotency_key FROM tickets WHERE tenant_id = $1 AND (
               (status = 'retrying' AND next_attempt_at <= $2)
               OR (status = 'pending' AND COALESCE(next_attempt_at, created_at + make_interval(secs => $5)) <= $2))
             ORDER BY COALESCE(next_attempt_at, created_at) LIMIT $3 FOR UPDATE SKIP LOCKED)
           RETURNING ${ticketColumns}`,
          [context.tenantId, at, limit, leaseSeconds, pendingStaleSeconds],
        );
        return result.rows.map(toLedgerTicket);
      }),
  });

  const notices = defineRepository({
    /** Stores a notice. Returns false when the same report already has a notice for this reason. */
    insert: (context: TenantContext, notice: NoticeRow) =>
      database.withTenant(context, async (client) => {
        const result = await client.query(
          `INSERT INTO responder_notices (tenant_id, notice_id, report_id, correlation_id, reason_code, severity_level, delivery_status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) ON CONFLICT (tenant_id, report_id, reason_code) DO NOTHING`,
          [context.tenantId, notice.noticeId, notice.reportId, notice.correlationId, notice.reasonCode, notice.severityLevel, notice.deliveryStatus, notice.createdAt],
        );
        return result.rowCount === 1;
      }),
    setDelivery: (context: TenantContext, noticeId: string, status: NoticeRow["deliveryStatus"], at: Date) =>
      database.withTenant(context, async (client) => {
        await client.query("UPDATE responder_notices SET delivery_status = $3, updated_at = $4 WHERE tenant_id = $1 AND notice_id = $2", [context.tenantId, noticeId, status, at]);
      }),
    list: (context: TenantContext) =>
      database.withTenant(context, async (client) => {
        const result = await client.query<{
          notice_id: string;
          report_id: string;
          correlation_id: string;
          reason_code: NoticeRow["reasonCode"];
          severity_level: SeverityLevel;
          delivery_status: NoticeRow["deliveryStatus"];
          created_at: Date;
        }>(
          "SELECT notice_id, report_id, correlation_id, reason_code, severity_level, delivery_status, created_at FROM responder_notices WHERE tenant_id = $1 ORDER BY created_at, notice_id",
          [context.tenantId],
        );
        return result.rows.map(
          (row): NoticeRow => ({
            noticeId: row.notice_id,
            reportId: row.report_id,
            correlationId: row.correlation_id,
            reasonCode: row.reason_code,
            severityLevel: row.severity_level,
            deliveryStatus: row.delivery_status,
            createdAt: row.created_at,
          }),
        );
      }),
  });

  return { calls, reports, transcripts, employees, notices, tickets };
}
