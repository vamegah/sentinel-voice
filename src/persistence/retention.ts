// Retention jobs and personal-data deletion (T-044; requirements 6 Audit & Compliance; design Retention;
// decisions D-05 and 0007). Deletion runs only through the database functions in
// db/migrations/0004_retention.sql, under the tenant's context and row-level security:
// - purge_expired takes the retention periods from the tenant's stored config and the time from the database
//   clock, so this code cannot make data expire early;
// - purge_idempotency_keys (migration 0010, OQ-37) removes ticket_create keys whose ticket is gone and other keys
//   older than the report retention period;
// - delete_personal_data removes one token's personal values, employee row and redacted transcripts.
// Neither touches audit_log (tokens and hashes only), so the tenant's hash chain still verifies. Each run and
// each deletion is audited. No claim is made that this meets any law's deletion requirements.
import { authorize, type Subject } from "../domain/rbac.js";
import { ForbiddenError, ValidationError } from "../errors/index.js";
import { errorFields, type Logger } from "../observability/log.js";
import type { IdPort } from "../ports/id.js";
import type { AuditPort } from "../ports/services.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import type { TenantContext } from "../tenancy/context.js";
import type { TenantDatabase } from "./db.js";

export interface PurgeCounts {
  readonly transcripts: number;
  readonly reports: number;
  readonly tickets: number;
  readonly ticketAttempts: number;
  readonly notices: number;
  readonly calls: number;
  /** Idempotency keys removed by purge_idempotency_keys (migration 0010, OQ-37). */
  readonly idempotencyKeys: number;
}

export interface PersonalDataCounts {
  readonly personalValues: number;
  readonly employees: number;
  readonly transcripts: number;
}

const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;

/** The two database functions, called under the tenant's context. */
export class PostgresRetention {
  constructor(private readonly database: TenantDatabase) {}

  async purgeExpired(context: TenantContext): Promise<PurgeCounts> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{
        deleted_transcripts: number;
        deleted_reports: number;
        deleted_tickets: number;
        deleted_attempts: number;
        deleted_notices: number;
        deleted_calls: number;
      }>("SELECT * FROM purge_expired($1)", [context.tenantId]);
      const row = result.rows[0];
      if (row === undefined) throw new Error("purge_expired returned no row");
      // After purge_expired in the same transaction, so ticket_create keys of the tickets it just deleted go too.
      const keys = await client.query<{ purge_idempotency_keys: number }>("SELECT purge_idempotency_keys($1)", [context.tenantId]);
      return {
        transcripts: row.deleted_transcripts,
        reports: row.deleted_reports,
        tickets: row.deleted_tickets,
        ticketAttempts: row.deleted_attempts,
        notices: row.deleted_notices,
        calls: row.deleted_calls,
        idempotencyKeys: keys.rows[0]?.purge_idempotency_keys ?? 0,
      };
    });
  }

  async deletePersonalData(context: TenantContext, token: string): Promise<PersonalDataCounts> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ deleted_values: number; deleted_employees: number; deleted_transcripts: number }>(
        "SELECT * FROM delete_personal_data($1, $2)",
        [context.tenantId, token],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("delete_personal_data returned no row");
      return { personalValues: row.deleted_values, employees: row.deleted_employees, transcripts: row.deleted_transcripts };
    });
  }
}

export interface RetentionDependencies {
  readonly store: Pick<PostgresRetention, "purgeExpired" | "deletePersonalData">;
  readonly audit: AuditPort;
  readonly ids: IdPort;
  readonly logger: Logger;
  /** Every tenant, from the database (list_tenants, decision 0006). Needed by runOnce only. */
  readonly tenants?: () => Promise<readonly ResolvedTenant[]>;
}

export interface RetentionRunResult {
  readonly tenants: number;
  readonly failed: number;
  readonly deleted: number;
}

function total(counts: PurgeCounts): number {
  return counts.transcripts + counts.reports + counts.tickets + counts.ticketAttempts + counts.notices + counts.calls + counts.idempotencyKeys;
}

export class RetentionService {
  constructor(private readonly deps: RetentionDependencies) {}

  /** Purges one tenant's expired data and audits the run (retention_run, counts only). */
  async purgeTenant(context: TenantContext): Promise<PurgeCounts> {
    const counts = await this.deps.store.purgeExpired(context);
    await this.deps.audit.append(context, {
      eventType: "retention_run",
      eventKey: `run.${this.deps.ids.newId()}`,
      actor: "system",
      payload: {
        transcripts_deleted: counts.transcripts,
        reports_deleted: counts.reports,
        tickets_deleted: counts.tickets,
        ticket_attempts_deleted: counts.ticketAttempts,
        notices_deleted: counts.notices,
        calls_deleted: counts.calls,
        idempotency_keys_deleted: counts.idempotencyKeys,
      },
    });
    return counts;
  }

  /** One pass over every tenant. Never throws; a failing tenant is logged and the others still run. */
  async runOnce(): Promise<RetentionRunResult> {
    const result = { tenants: 0, failed: 0, deleted: 0 };
    if (this.deps.tenants === undefined) return result;
    let tenants: readonly ResolvedTenant[];
    try {
      tenants = await this.deps.tenants();
    } catch (error) {
      this.deps.logger.error("retention.tenants_failed", errorFields(error));
      return result;
    }
    for (const tenant of tenants) {
      try {
        const counts = await this.purgeTenant(tenant.context);
        result.tenants += 1;
        result.deleted += total(counts);
        this.deps.logger.info("retention.purged", { tenant_ref: tenant.context.tenantRef, count: total(counts) });
      } catch (error) {
        result.failed += 1;
        this.deps.logger.error("retention.purge_failed", { tenant_ref: tenant.context.tenantRef, ...errorFields(error) });
      }
    }
    return result;
  }

  /**
   * Deletes one person's personal data in the subject's own tenant. The subject comes from a verified
   * session or operator identity, never from request fields, and needs retention.manage (Tenant Admin).
   * Audited as personal_data_deleted with the token and counts; running it again deletes nothing more.
   */
  async deletePersonalData(subject: Subject, context: TenantContext, token: string): Promise<PersonalDataCounts> {
    const decision = authorize(subject, "retention.manage", { tenantId: context.tenantId });
    if (!decision.allowed) throw new ForbiddenError("retention.manage", decision.reason);
    if (!tokenPattern.test(token)) throw new ValidationError("personal data token", ["token"]);
    if (!tokenPattern.test(subject.subjectRef)) throw new ValidationError("subject", ["subjectRef"]);
    const counts = await this.deps.store.deletePersonalData(context, token);
    await this.deps.audit.append(context, {
      eventType: "personal_data_deleted",
      eventKey: `request.${this.deps.ids.newId()}`,
      actor: subject.subjectRef,
      payload: {
        subject_token: token,
        personal_values_deleted: counts.personalValues,
        employees_deleted: counts.employees,
        transcripts_deleted: counts.transcripts,
      },
    });
    return counts;
  }
}

/** Runs the retention pass every intervalMs without overlapping runs. Returns a stop function. */
export function startRetentionLoop(service: RetentionService, intervalMs: number): () => Promise<void> {
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running !== undefined) return;
    running = service.runOnce().finally(() => {
      running = undefined;
    });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
