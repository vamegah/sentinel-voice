// Persistence for the admin API (T-050; contracts/openapi/admin.json; decisions 0011 and 0012). Every method
// except resolveSession takes a TenantContext and runs under that tenant's row-level security. resolveSession
// runs before a tenant is known and goes through resolve_admin_session (migration 0007), which returns only the
// one session whose hash matches. Tenant config changes go through update_tenant_config, which accepts only the
// editable settings and checks the ETag.
import type { AuditRecord } from "../domain/audit-chain.js";
import type { Role } from "../domain/rbac.js";
import type { SeverityLevel } from "../domain/severity.js";
import type { Region } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";
import { auditColumns, auditRecordFromRow, type AuditRow } from "./audit.js";
import type { TenantDatabase } from "./db.js";

export interface ResolvedSession {
  readonly tenantId: string;
  readonly tenantRef: string;
  readonly region: Region;
  readonly config: unknown;
  readonly userRef: string;
  readonly csrfToken: string;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  readonly expiresAt: Date;
  readonly roles: readonly string[];
}

export interface AdminUser {
  readonly userRef: string;
  readonly roles: readonly Role[];
  readonly createdAt: Date;
  readonly lastSignInAt?: Date;
}

export interface TicketSummaryRow {
  readonly reportId: string;
  readonly idempotencyKey: string;
  readonly reference?: string;
  readonly status: "pending" | "acked" | "retrying" | "dead";
  readonly severityLevel?: SeverityLevel;
  readonly escalated: boolean;
  readonly reviewFlag: boolean;
  readonly createdAt: Date;
}

export interface TicketDetailRow {
  readonly summary: TicketSummaryRow;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly attempts: readonly { attempt: number; outcome: "acked" | "timeout" | "error"; attemptedAt: Date }[];
}

/** A ticket for export (T-056): the summary plus the stored payload, from which export.ts picks allowlisted fields. */
export interface TicketExportRow {
  readonly summary: TicketSummaryRow;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Inclusive time range and row bound for an export read. */
export interface ExportRange {
  readonly from?: Date;
  readonly to?: Date;
  /** Read at most this many rows; the caller asks for one more than it allows, to detect an over-size export. */
  readonly limit: number;
}

export interface NoticeListRow {
  readonly noticeId: string;
  readonly reportId: string;
  readonly reasonCode: "critical_incident" | "handoff_failed" | "ticket_failed";
  readonly severityLevel: SeverityLevel;
  readonly deliveryStatus: "recorded" | "delivered" | "failed" | "not_configured";
  readonly createdAt: Date;
}

/** Keyset position for newest-first lists. */
export interface TimeCursor {
  readonly at: Date;
  readonly key: string;
}

const roleList: readonly string[] = ["field_worker", "compliance_officer", "on_call_responder", "tenant_admin"];
const ticketStatuses: readonly string[] = ["pending", "acked", "retrying", "dead"];
const severityLevels: readonly string[] = ["S1", "S2", "S3", "S4"];

interface TicketDbRow {
  report_id: string;
  idempotency_key: string;
  reference: string | null;
  status: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

function toSummary(row: TicketDbRow): TicketSummaryRow {
  const severity = (row.payload["severity"] ?? {}) as { level?: unknown; review_flag?: unknown };
  return {
    reportId: row.report_id,
    idempotencyKey: row.idempotency_key,
    ...(row.reference === null ? {} : { reference: row.reference }),
    status: (ticketStatuses.includes(row.status) ? row.status : "pending") as TicketSummaryRow["status"],
    ...(typeof severity.level === "string" && severityLevels.includes(severity.level) ? { severityLevel: severity.level as SeverityLevel } : {}),
    escalated: row.payload["escalated"] === true,
    reviewFlag: severity.review_flag === true,
    createdAt: row.created_at,
  };
}

/** The tickets a restricted reader (On-Call Responder, decision 0011 E) may see: reports with a responder notice. */
const escalatedOnly = "EXISTS (SELECT 1 FROM responder_notices n WHERE n.tenant_id = k.tenant_id AND n.report_id = k.report_id)";

export class PostgresAdminStore {
  constructor(private readonly database: TenantDatabase) {}

  // ---- Sessions ----

  async resolveSession(sessionHash: string): Promise<ResolvedSession | undefined> {
    const rows = await this.database.withoutTenant(async (client) => {
      const result = await client.query<{
        tenant_id: string;
        tenant_ref: string;
        region: Region;
        config: unknown;
        user_ref: string;
        csrf_token: string;
        created_at: Date;
        last_seen_at: Date;
        expires_at: Date;
        roles: string[];
      }>("SELECT * FROM resolve_admin_session($1)", [sessionHash]);
      return result.rows;
    });
    const row = rows[0];
    if (row === undefined) return undefined;
    return {
      tenantId: row.tenant_id,
      tenantRef: row.tenant_ref,
      region: row.region,
      config: row.config,
      userRef: row.user_ref,
      csrfToken: row.csrf_token,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      roles: row.roles,
    };
  }

  async createSession(context: TenantContext, session: { sessionHash: string; userRef: string; csrfToken: string; createdAt: Date; expiresAt: Date }): Promise<void> {
    await this.database.withTenant(context, async (client) => {
      await client.query(
        `INSERT INTO admin_sessions (session_hash, tenant_id, user_ref, csrf_token, created_at, last_seen_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6)`,
        [session.sessionHash, context.tenantId, session.userRef, session.csrfToken, session.createdAt, session.expiresAt],
      );
    });
  }

  async touchSession(context: TenantContext, sessionHash: string, at: Date): Promise<void> {
    await this.database.withTenant(context, async (client) => {
      await client.query("UPDATE admin_sessions SET last_seen_at = $3 WHERE tenant_id = $1 AND session_hash = $2", [context.tenantId, sessionHash, at]);
    });
  }

  async deleteSession(context: TenantContext, sessionHash: string): Promise<void> {
    await this.database.withTenant(context, async (client) => {
      await client.query("DELETE FROM admin_sessions WHERE tenant_id = $1 AND session_hash = $2", [context.tenantId, sessionHash]);
    });
  }

  // ---- Users and roles ----

  /** Returns the user for this IdP subject hash, creating it with no roles on first sign-in (decision 0011 D). */
  async signIn(context: TenantContext, user: { subjectHash: string; newUserRef: string; at: Date }): Promise<string> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ user_ref: string }>(
        `INSERT INTO admin_users (tenant_id, user_ref, subject_hash, created_at, last_sign_in_at) VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (tenant_id, subject_hash) DO UPDATE SET last_sign_in_at = EXCLUDED.last_sign_in_at
         RETURNING user_ref`,
        [context.tenantId, user.newUserRef, user.subjectHash, user.at],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("admin user row missing after sign-in");
      return row.user_ref;
    });
  }

  async listUsers(context: TenantContext, afterRef: string | undefined, limit: number): Promise<AdminUser[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ user_ref: string; created_at: Date; last_sign_in_at: Date | null; roles: string[] }>(
        `SELECT u.user_ref, u.created_at, u.last_sign_in_at,
                COALESCE((SELECT array_agg(r.role ORDER BY r.role) FROM admin_user_roles r WHERE r.tenant_id = u.tenant_id AND r.user_ref = u.user_ref), '{}') AS roles
         FROM admin_users u WHERE u.tenant_id = $1 AND ($2::text IS NULL OR u.user_ref > $2) ORDER BY u.user_ref LIMIT $3`,
        [context.tenantId, afterRef ?? null, limit],
      );
      return result.rows.map((row) => ({
        userRef: row.user_ref,
        roles: row.roles.filter((role) => roleList.includes(role)) as Role[],
        createdAt: row.created_at,
        ...(row.last_sign_in_at === null ? {} : { lastSignInAt: row.last_sign_in_at }),
      }));
    });
  }

  /**
   * Replaces a user's roles. Serialized per tenant, so two admins cannot both remove the last Tenant Admin.
   * Returns "not_found" for an unknown user and "last_admin" when no Tenant Admin would remain.
   */
  async setRoles(context: TenantContext, userRef: string, newRoles: readonly Role[]): Promise<AdminUser | "not_found" | "last_admin"> {
    return await this.database.withTenant(context, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`admin-roles|${context.tenantId}`]);
      const user = await client.query<{ created_at: Date; last_sign_in_at: Date | null }>(
        "SELECT created_at, last_sign_in_at FROM admin_users WHERE tenant_id = $1 AND user_ref = $2",
        [context.tenantId, userRef],
      );
      const found = user.rows[0];
      if (found === undefined) return "not_found";
      if (!newRoles.includes("tenant_admin")) {
        const others = await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM admin_user_roles WHERE tenant_id = $1 AND role = 'tenant_admin' AND user_ref <> $2",
          [context.tenantId, userRef],
        );
        if ((others.rows[0]?.n ?? 0) === 0) return "last_admin";
      }
      await client.query("DELETE FROM admin_user_roles WHERE tenant_id = $1 AND user_ref = $2", [context.tenantId, userRef]);
      for (const role of newRoles) {
        await client.query("INSERT INTO admin_user_roles (tenant_id, user_ref, role) VALUES ($1, $2, $3)", [context.tenantId, userRef, role]);
      }
      return { userRef, roles: [...newRoles].sort(), createdAt: found.created_at, ...(found.last_sign_in_at === null ? {} : { lastSignInAt: found.last_sign_in_at }) };
    });
  }

  /**
   * Gives tenant_admin to a signed-in user only while the tenant has no Tenant Admin (decision 0013 E: the
   * operator bootstrap). Serialized with setRoles, so it cannot race an admin's own change.
   */
  async grantFirstAdmin(context: TenantContext, userRef: string): Promise<"granted" | "admin_exists" | "not_found"> {
    return await this.database.withTenant(context, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`admin-roles|${context.tenantId}`]);
      const user = await client.query("SELECT 1 FROM admin_users WHERE tenant_id = $1 AND user_ref = $2", [context.tenantId, userRef]);
      if (user.rowCount !== 1) return "not_found";
      const admins = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM admin_user_roles WHERE tenant_id = $1 AND role = 'tenant_admin'", [context.tenantId]);
      if ((admins.rows[0]?.n ?? 0) > 0) return "admin_exists";
      await client.query("INSERT INTO admin_user_roles (tenant_id, user_ref, role) VALUES ($1, $2, 'tenant_admin')", [context.tenantId, userRef]);
      return "granted";
    });
  }

  // ---- Tickets and notices ----

  async listTickets(
    context: TenantContext,
    query: { after?: TimeCursor; limit: number; status?: string; severity?: string; escalatedOnly: boolean },
  ): Promise<TicketSummaryRow[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<TicketDbRow>(
        `SELECT k.report_id, k.idempotency_key, k.reference, k.status, k.payload, k.created_at FROM tickets k
         WHERE k.tenant_id = $1
           AND ($2::timestamptz IS NULL OR (k.created_at, k.idempotency_key) < ($2::timestamptz, $3::text))
           AND ($4::text IS NULL OR k.status = $4)
           AND ($5::text IS NULL OR k.payload -> 'severity' ->> 'level' = $5)
           AND (NOT $6::boolean OR ${escalatedOnly})
         ORDER BY k.created_at DESC, k.idempotency_key DESC LIMIT $7`,
        [context.tenantId, query.after?.at ?? null, query.after?.key ?? null, query.status ?? null, query.severity ?? null, query.escalatedOnly, query.limit],
      );
      return result.rows.map(toSummary);
    });
  }

  /** The newest ticket of a report, with its attempts; undefined if none or not visible to a restricted reader. */
  async getTicket(context: TenantContext, reportId: string, escalatedOnlyReader: boolean): Promise<TicketDetailRow | undefined> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<TicketDbRow>(
        `SELECT k.report_id, k.idempotency_key, k.reference, k.status, k.payload, k.created_at FROM tickets k
         WHERE k.tenant_id = $1 AND k.report_id = $2 AND (NOT $3::boolean OR ${escalatedOnly})
         ORDER BY k.created_at DESC, k.idempotency_key DESC LIMIT 1`,
        [context.tenantId, reportId, escalatedOnlyReader],
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      const attempts = await client.query<{ attempt: number; outcome: "acked" | "timeout" | "error"; attempted_at: Date }>(
        "SELECT attempt, outcome, attempted_at FROM ticket_attempts WHERE tenant_id = $1 AND idempotency_key = $2 ORDER BY attempt LIMIT 20",
        [context.tenantId, row.idempotency_key],
      );
      return {
        summary: toSummary(row),
        payload: row.payload,
        attempts: attempts.rows.map((attempt) => ({ attempt: attempt.attempt, outcome: attempt.outcome, attemptedAt: attempt.attempted_at })),
      };
    });
  }

  async listNotices(context: TenantContext, after: TimeCursor | undefined, limit: number): Promise<NoticeListRow[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{
        notice_id: string;
        report_id: string;
        reason_code: NoticeListRow["reasonCode"];
        severity_level: SeverityLevel;
        delivery_status: NoticeListRow["deliveryStatus"];
        created_at: Date;
      }>(
        `SELECT notice_id, report_id, reason_code, severity_level, delivery_status, created_at FROM responder_notices
         WHERE tenant_id = $1 AND ($2::timestamptz IS NULL OR (created_at, notice_id) < ($2::timestamptz, $3::uuid))
         ORDER BY created_at DESC, notice_id DESC LIMIT $4`,
        [context.tenantId, after?.at ?? null, after?.key ?? null, limit],
      );
      return result.rows.map((row) => ({
        noticeId: row.notice_id,
        reportId: row.report_id,
        reasonCode: row.reason_code,
        severityLevel: row.severity_level,
        deliveryStatus: row.delivery_status,
        createdAt: row.created_at,
      }));
    });
  }

  // ---- Exports (T-056) ----

  /** The tenant's tickets in the range, oldest first. Only callers with an unrestricted ticket.export grant reach this. */
  async exportTickets(context: TenantContext, range: ExportRange): Promise<TicketExportRow[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<TicketDbRow>(
        `SELECT k.report_id, k.idempotency_key, k.reference, k.status, k.payload, k.created_at FROM tickets k
         WHERE k.tenant_id = $1 AND ($2::timestamptz IS NULL OR k.created_at >= $2) AND ($3::timestamptz IS NULL OR k.created_at <= $3)
         ORDER BY k.created_at, k.idempotency_key LIMIT $4`,
        [context.tenantId, range.from ?? null, range.to ?? null, range.limit],
      );
      return result.rows.map((row) => ({ summary: toSummary(row), payload: row.payload }));
    });
  }

  /** The tenant's audit records in the range, in chain order. */
  async exportAudit(context: TenantContext, range: ExportRange): Promise<AuditRecord[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<AuditRow>(
        `SELECT ${auditColumns} FROM audit_log
         WHERE tenant_id = $1 AND ($2::timestamptz IS NULL OR created_at >= $2) AND ($3::timestamptz IS NULL OR created_at <= $3)
         ORDER BY seq LIMIT $4`,
        [context.tenantId, range.from ?? null, range.to ?? null, range.limit],
      );
      return result.rows.map(auditRecordFromRow);
    });
  }

  // ---- Audit ----

  async listAudit(context: TenantContext, query: { afterSeq: number; limit: number; reportId?: string }): Promise<AuditRecord[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<AuditRow>(
        `SELECT ${auditColumns} FROM audit_log WHERE tenant_id = $1 AND seq > $2 AND ($3::uuid IS NULL OR call_id = $3) ORDER BY seq LIMIT $4`,
        [context.tenantId, query.afterSeq, query.reportId ?? null, query.limit],
      );
      return result.rows.map(auditRecordFromRow);
    });
  }

  // ---- Tenant config ----

  /** The stored config and its ETag (SHA-256 of its stored JSON text, computed by the database). */
  async readConfig(context: TenantContext): Promise<{ config: unknown; etag: string } | undefined> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ config: unknown; etag: string }>(
        "SELECT config, encode(sha256(convert_to(config::text, 'UTF8')), 'hex') AS etag FROM tenants WHERE tenant_id = $1",
        [context.tenantId],
      );
      return result.rows[0];
    });
  }

  /** Applies editable changes if the ETag still matches. Returns the new stored config, or "stale". */
  async updateConfig(context: TenantContext, expectedEtag: string, changes: Readonly<Record<string, unknown>>): Promise<unknown> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ new_config: unknown }>("SELECT new_config FROM update_tenant_config($1, $2, $3)", [
        context.tenantId,
        expectedEtag,
        JSON.stringify(changes),
      ]);
      const row = result.rows[0];
      return row === undefined ? "stale" : row.new_config;
    });
  }
}
