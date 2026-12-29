// Request validation and response shaping for the admin API (contracts/openapi/admin.json). Request schemas reuse
// the tenant config model's field rules (src/tenancy/config.ts), so the editable settings cannot drift from it.
// Response builders emit exactly the contract's fields; tests validate them against the contract.
import { z } from "zod";
import { roles, type Role } from "../domain/rbac.js";
import { canonicalJson, type AuditRecord } from "../domain/audit-chain.js";
import type { AdminUser, NoticeListRow, TicketDetailRow, TicketSummaryRow, TimeCursor } from "../persistence/admin.js";
import { tenantConfigSchema, type TenantConfig } from "../tenancy/config.js";
import { problems } from "./problem.js";

const shape = tenantConfigSchema.shape;
const retentionShape = shape.retention.shape;
const relayShape = shape.relay.shape;

/** The settings a Tenant Admin may change (decision 0011 C). */
export const editableKeys = ["consent_text", "on_call_numbers", "retention", "relay", "blocked_caller_hashes", "cross_region_opt_in"] as const;

export const configUpdateSchema = z
  .object({
    consent_text: shape.consent_text.optional(),
    on_call_numbers: shape.on_call_numbers.max(10).optional(),
    retention: z.object({ reports_days: retentionShape.reports_days.unwrap(), transcripts_days: retentionShape.transcripts_days.unwrap() }).strict().optional(),
    relay: z
      .object({
        interrupt_sensitivity: relayShape.interrupt_sensitivity,
        turn_min_silence_ms: relayShape.turn_min_silence_ms,
        ignore_backchannel: relayShape.ignore_backchannel,
      })
      .strict()
      .optional(),
    blocked_caller_hashes: shape.blocked_caller_hashes.unwrap().optional(),
    cross_region_opt_in: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "at least one setting" });
export type ConfigUpdate = z.output<typeof configUpdateSchema>;

export const roleUpdateSchema = z.object({ roles: z.array(z.enum(roles)).max(4) }).strict();
export const deletionSchema = z.object({ token: z.string().regex(/^tok_[A-Za-z0-9]{16,64}$/) }).strict();
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;

/** Parses with a zod schema or throws a 400 problem naming the failing fields only. */
export function parseOr400<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw problems.badRequest([...new Set(result.error.issues.map((issue) => issue.path.map(String).join(".") || "(body)"))]);
  return result.data;
}

/** Page size from the query: 1 to 100, default 50. */
export function pageLimit(raw: unknown): number {
  if (raw === undefined) return 50;
  if (typeof raw !== "string" || !/^[0-9]{1,3}$/.test(raw)) throw problems.badRequest(["limit"]);
  const value = Number(raw);
  if (value < 1 || value > 100) throw problems.badRequest(["limit"]);
  return value;
}

const cursorPattern = /^[A-Za-z0-9_-]{1,200}$/;

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(raw: unknown): unknown {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !cursorPattern.test(raw)) throw problems.badRequest(["cursor"]);
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw problems.badRequest(["cursor"]);
  }
}

export function timeCursor(raw: unknown, keyPattern: RegExp): TimeCursor | undefined {
  const value = decodeCursor(raw);
  if (value === undefined) return undefined;
  const parsed = z.object({ at: z.iso.datetime(), key: z.string().regex(keyPattern) }).strict().safeParse(value);
  if (!parsed.success) throw problems.badRequest(["cursor"]);
  return { at: new Date(parsed.data.at), key: parsed.data.key };
}

export function seqCursor(raw: unknown): number {
  const value = decodeCursor(raw);
  if (value === undefined) return 0;
  const parsed = z.object({ seq: z.number().int().min(0) }).strict().safeParse(value);
  if (!parsed.success) throw problems.badRequest(["cursor"]);
  return parsed.data.seq;
}

export function refCursor(raw: unknown): string | undefined {
  const value = decodeCursor(raw);
  if (value === undefined) return undefined;
  const parsed = z.object({ ref: z.string().regex(tokenPattern) }).strict().safeParse(value);
  if (!parsed.success) throw problems.badRequest(["cursor"]);
  return parsed.data.ref;
}

/** A page from `limit + 1` rows: the extra row only tells whether there is a next page. */
export function page<R, V>(rows: readonly R[], limit: number, view: (row: R) => V, cursorOf: (row: R) => unknown): { items: V[]; next_cursor?: string } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items: items.map(view), ...(rows.length > limit && last !== undefined ? { next_cursor: encodeCursor(cursorOf(last)) } : {}) };
}

export function ticketView(row: TicketSummaryRow) {
  return {
    report_id: row.reportId,
    ...(row.reference === undefined ? {} : { reference: row.reference }),
    status: row.status,
    ...(row.severityLevel === undefined ? {} : { severity_level: row.severityLevel }),
    escalated: row.escalated,
    review_flag: row.reviewFlag,
    created_at: row.createdAt.toISOString(),
  };
}

export function ticketDetailView(row: TicketDetailRow) {
  const severity = (row.payload["severity"] ?? {}) as { matrix_version?: unknown };
  const reporter = row.payload["reporter_token"];
  const incident = row.payload["incident"];
  return {
    ticket: ticketView(row.summary),
    ...(typeof reporter === "string" && tokenPattern.test(reporter) ? { reporter_token: reporter } : {}),
    ...(typeof severity.matrix_version === "string" ? { matrix_version: severity.matrix_version } : {}),
    incident: typeof incident === "object" && incident !== null && !Array.isArray(incident) ? incident : {},
    attempts: row.attempts.map((attempt) => ({ attempt: attempt.attempt, outcome: attempt.outcome, attempted_at: attempt.attemptedAt.toISOString() })),
  };
}

export function noticeView(row: NoticeListRow) {
  return {
    notice_id: row.noticeId,
    report_id: row.reportId,
    reason_code: row.reasonCode,
    severity_level: row.severityLevel,
    delivery_status: row.deliveryStatus,
    created_at: row.createdAt.toISOString(),
  };
}

export function userView(user: AdminUser) {
  return {
    user_ref: user.userRef,
    roles: [...user.roles] as Role[],
    created_at: user.createdAt.toISOString(),
    ...(user.lastSignInAt === undefined ? {} : { last_sign_in_at: user.lastSignInAt.toISOString() }),
  };
}

export function auditView(record: AuditRecord): AuditRecord {
  return record;
}

/** Editable settings plus read-only facts; no secret reference, credential or Account SID (decision 0011 C). */
export function configView(config: TenantConfig) {
  return {
    editable: {
      consent_text: config.consent_text,
      on_call_numbers: config.on_call_numbers,
      retention: { reports_days: config.retention.reports_days, transcripts_days: config.retention.transcripts_days },
      relay: {
        interrupt_sensitivity: config.relay.interrupt_sensitivity,
        turn_min_silence_ms: config.relay.turn_min_silence_ms,
        ignore_backchannel: config.relay.ignore_backchannel,
      },
      blocked_caller_hashes: config.blocked_caller_hashes,
      cross_region_opt_in: config.cross_region_opt_in,
    },
    read_only: {
      tenant_ref: config.tenant_ref,
      region: config.region,
      llm_provider: config.llm.provider,
      llm_model: config.llm.model,
      ticketing_kind: config.ticketing.kind,
      severity_matrix_version: config.severity_matrix_version,
    },
  };
}

/**
 * The editable settings whose effective value differs between two parsed tenant configs. Comparing parsed configs
 * means a submitted value equal to the current one (or to its schema default) does not count as a change.
 */
export function changedKeys(before: TenantConfig, after: TenantConfig): (typeof editableKeys)[number][] {
  return editableKeys.filter((key) => canonicalJson(before[key]) !== canonicalJson(after[key]));
}

/** The stored config with the changes applied the same way update_tenant_config does, for validation first. */
export function mergeConfig(stored: unknown, changes: ConfigUpdate): unknown {
  const base = typeof stored === "object" && stored !== null ? (stored as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...base, ...changes };
  if (changes.retention !== undefined) next["retention"] = { ...((base["retention"] ?? {}) as object), ...changes.retention };
  if (changes.relay !== undefined) next["relay"] = { ...((base["relay"] ?? {}) as object), ...changes.relay, dtmf_detection: true };
  return next;
}
