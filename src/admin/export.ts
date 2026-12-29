// Audited CSV and JSON export of a tenant's tickets or audit records (T-056; requirements 3 and 4.5; contracts/
// openapi/admin.json POST /exports; decision 0017). Pure: request validation, the fixed column lists and the file
// encoders. The route in server.ts reads the rows under the caller's tenant, writes the audit record, then sends.
//
// Columns are an allowlist. Ticket exports carry the report's identifiers, status, rules-engine severity and the
// structured incident facts only; free-text slot values (location, hazard, corrective action, summary) and
// transcripts never leave through an export (decision 0017 B).
import { z } from "zod";
import { canonicalJson, type AuditRecord } from "../domain/audit-chain.js";
import type { TicketExportRow } from "../persistence/admin.js";

/** The most rows one export may hold (contract: 422 above this). */
export const EXPORT_ROW_LIMIT = 10_000;

const timestamp = z.iso.datetime();

export const exportRequestSchema = z
  .object({
    kind: z.enum(["tickets", "audit"]),
    format: z.enum(["csv", "json"]),
    from: timestamp.optional(),
    to: timestamp.optional(),
  })
  .strict()
  .refine((value) => value.from === undefined || value.to === undefined || Date.parse(value.from) <= Date.parse(value.to), { path: ["to"], message: "must not be before from" });
export type ExportRequest = z.output<typeof exportRequestSchema>;

type Cell = string | number | boolean | undefined;
type ExportRecord = Readonly<Record<string, Cell>>;

export const ticketColumns = [
  "report_id",
  "reference",
  "status",
  "severity_level",
  "matrix_version",
  "review_flag",
  "escalated",
  "reporter_token",
  "immediate_risk",
  "people_count",
  "injured_count",
  "injury_type",
  "created_at",
] as const;

export const auditColumns = ["seq", "created_at", "event_type", "actor", "call_id", "event_key", "payload", "prev_hash", "hash"] as const;

const tokenShape = /^tok_[A-Za-z0-9]{16,64}$/;
const immediateRisk = ["yes", "no", "unknown"];
const injuryTypes = ["none", "first_aid", "medical_treatment", "lost_time", "fatality", "unknown"];

function int(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}
function oneOf(value: unknown, allowed: readonly string[]): string | undefined {
  return typeof value === "string" && allowed.includes(value) ? value : undefined;
}

/** One ticket as an export record: allowlisted columns only, every value checked for its shape. */
export function ticketRecord(row: TicketExportRow): ExportRecord {
  const payload = row.payload;
  const severity = (payload["severity"] ?? {}) as Record<string, unknown>;
  const incident = (typeof payload["incident"] === "object" && payload["incident"] !== null ? payload["incident"] : {}) as Record<string, unknown>;
  const people = (typeof incident["people_involved"] === "object" && incident["people_involved"] !== null ? incident["people_involved"] : {}) as Record<string, unknown>;
  const reporter = payload["reporter_token"];
  const matrix = severity["matrix_version"];
  return {
    report_id: row.summary.reportId,
    reference: row.summary.reference,
    status: row.summary.status,
    severity_level: row.summary.severityLevel,
    matrix_version: typeof matrix === "string" && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(matrix) ? matrix : undefined,
    review_flag: row.summary.reviewFlag,
    escalated: row.summary.escalated,
    reporter_token: typeof reporter === "string" && tokenShape.test(reporter) ? reporter : undefined,
    immediate_risk: oneOf(incident["immediate_risk"], immediateRisk),
    people_count: int(people["count"]),
    injured_count: int(people["injured_count"]),
    injury_type: oneOf(people["injury_type"], injuryTypes),
    created_at: row.summary.createdAt.toISOString(),
  };
}

/** One audit record as an export record. The payload holds no free text by schema; it is kept as canonical JSON. */
export function auditRecord(record: AuditRecord): ExportRecord {
  return {
    seq: record.seq,
    created_at: record.created_at,
    event_type: record.event_type,
    actor: record.actor,
    call_id: record.call_id,
    event_key: record.event_key,
    payload: canonicalJson(record.payload),
    prev_hash: record.prev_hash,
    hash: record.hash,
  };
}

/**
 * One CSV cell (RFC 4180): quoted when needed, and prefixed with an apostrophe when a spreadsheet would read it as a
 * formula (OWASP CSV injection guidance: =, +, -, @, tab, carriage return).
 */
export function csvCell(value: Cell): string {
  if (value === undefined) return "";
  let text = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(columns: readonly string[], records: readonly ExportRecord[]): string {
  const lines = [columns.join(","), ...records.map((record) => columns.map((column) => csvCell(record[column])).join(","))];
  return `${lines.join("\r\n")}\r\n`;
}

/** JSON array of objects; absent values are left out. */
export function toJson(columns: readonly string[], records: readonly ExportRecord[]): string {
  return JSON.stringify(
    records.map((record) => Object.fromEntries(columns.filter((column) => record[column] !== undefined).map((column) => [column, record[column]]))),
  );
}

/** Body, content type and file name for an export. */
export function encodeExport(request: ExportRequest, records: readonly ExportRecord[], now: Date): { body: string; contentType: string; fileName: string } {
  const columns = request.kind === "tickets" ? ticketColumns : auditColumns;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const fileName = `sentinelvoice-${request.kind}-${stamp}.${request.format}`;
  return request.format === "csv"
    ? { body: toCsv(columns, records), contentType: "text/csv; charset=utf-8", fileName }
    : { body: toJson(columns, records), contentType: "application/json; charset=utf-8", fileName };
}
