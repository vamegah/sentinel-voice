// T-044 integration tests against a real local PostgreSQL: retention purge and personal-data deletion
// (db/migrations/0004_retention.sql, src/persistence/retention.ts). They run only when
// SENTINEL_TEST_DATABASE_URL points at the local owner connection; default `npm test` skips them.
// Each run recreates its own database. Data is synthetic.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { systemClock } from "../../src/adapters/system/clock.js";
import type { RedactedText } from "../../src/domain/redact.js";
import { ForbiddenError, ValidationError } from "../../src/errors/index.js";
import { createLogger } from "../../src/observability/log.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { createRepositories } from "../../src/persistence/repositories.js";
import { PostgresRetention, RetentionService } from "../../src/persistence/retention.js";
import { PostgresTenantResolver } from "../../src/persistence/tenant-resolver.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_retention";
const migrations = join(process.cwd(), "db", "migrations");
function withDatabase(url: string, database: string, user?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}

const day = 86_400_000;
const now = Date.now();
const ago = (days: number): Date => new Date(now - days * day);
const correlationId = "4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d";
// Tenant A keeps the stored retention block empty, so purge_expired uses its 2555-day default.
const rawConfigA = demoTenantConfig();
const configA = parseTenantConfig(rawConfigA);
const configB = parseTenantConfig({ ...demoTenantConfigB(), retention: { reports_days: 30, transcripts_days: 7 } });
const contextA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const contextB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });
const workerToken = "tok_WORKERDELETEME0001";
const otherToken = "tok_WORKERKEEPME00002";
const adminToken = "tok_ADMINSYNTHETIC0001";
const admin = { tenantId: contextA.tenantId, roles: ["tenant_admin"], subjectRef: adminToken };

describe.skipIf(adminUrl === undefined)("retention and personal-data deletion on PostgreSQL (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;
  let repositories: ReturnType<typeof createRepositories>;
  let audit: PostgresAuditStore;
  let service: RetentionService;

  interface Seeded {
    readonly callId: string;
    readonly reportId: string;
  }
  /** One call with a report, a transcript segment, an acked ticket, a notice and an audit record. */
  async function seedReport(context: TenantContext, at: Date, transcriptExpiresAt: Date, reporter?: string): Promise<Seeded> {
    const callId = randomUUID();
    const reportId = randomUUID();
    const key = createHash("sha256").update(reportId).digest("hex");
    await repositories.calls.create(context, { callId, callSid: `CALL-${callId}`, startedAt: at });
    await repositories.reports.save(
      context,
      { reportId, callId, version: 1, slots: { location: "Bay 4" }, severityLevel: "S2", matrixVersion: "1.0.0", reviewFlag: false },
      at,
    );
    await repositories.transcripts.append(context, { callId, seq: 1, text: "synthetic redacted text" as RedactedText, at, expiresAt: transcriptExpiresAt });
    await repositories.tickets.begin(context, { reportId, idempotencyKey: key, payload: reporter === undefined ? {} : { reporter_token: reporter }, at });
    await repositories.tickets.recordAttempt(context, { idempotencyKey: key, attempt: 1, outcome: "acked", at, reference: "SV-0001" });
    await repositories.notices.insert(context, {
      noticeId: randomUUID(),
      reportId,
      correlationId,
      reasonCode: "critical_incident",
      severityLevel: "S2",
      deliveryStatus: "recorded",
      createdAt: at,
    });
    await audit.append(context, { callId: reportId, eventType: "report_finalized", eventKey: "final", actor: reporter ?? "system", payload: { version: 1 } });
    return { callId, reportId };
  }

  async function count(context: TenantContext, table: string, where = "true", values: readonly unknown[] = []): Promise<number> {
    return await database.withTenant(context, async (client) => {
      const result = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND ${where}`, [context.tenantId, ...values]);
      return result.rows[0]?.n ?? -1;
    });
  }

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, migrations);
    const insertTenant = "INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)";
    await ownerPool.query(insertTenant, [configA.tenant_id, configA.tenant_ref, configA.twilio_account_sid, configA.region, JSON.stringify(rawConfigA)]);
    await ownerPool.query(insertTenant, [configB.tenant_id, configB.tenant_ref, configB.twilio_account_sid, configB.region, JSON.stringify(configB)]);
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 4 });
    database = new TenantDatabase(servicePool);
    repositories = createRepositories(database);
    audit = new PostgresAuditStore(database, systemClock);
    const logger = createLogger({ level: "error", clock: systemClock, sink: () => undefined });
    service = new RetentionService({
      store: new PostgresRetention(database),
      audit,
      ids: new SequentialIds(),
      logger,
      tenants: () => new PostgresTenantResolver(database).listTenants(correlationId),
    });
  });
  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  it("removes expired data with its dependent rows, keeps the rest, audits the run and the chain still verifies", async () => {
    const expired = await seedReport(contextA, ago(2600), ago(2510));
    const recent = await seedReport(contextA, ago(10), new Date(now + 80 * day));
    const recentExpiredTranscript = await seedReport(contextA, ago(100), ago(10));
    const orphanCall = randomUUID();
    await repositories.calls.create(contextA, { callId: orphanCall, callSid: `CALL-${orphanCall}`, startedAt: ago(2600) });
    const oldInB = await seedReport(contextB, ago(2600), ago(2510));

    const counts = await service.purgeTenant(contextA);
    expect(counts).toEqual({ transcripts: 2, reports: 1, tickets: 1, ticketAttempts: 1, notices: 1, calls: 2, idempotencyKeys: 0 });

    expect(await count(contextA, "reports", "report_id = $2", [expired.reportId])).toBe(0);
    expect(await count(contextA, "calls", "call_id = ANY ($2)", [[expired.callId, orphanCall]])).toBe(0);
    expect(await count(contextA, "tickets", "report_id = $2", [expired.reportId])).toBe(0);
    expect(await count(contextA, "responder_notices", "report_id = $2", [expired.reportId])).toBe(0);
    expect(await count(contextA, "reports", "report_id = $2", [recent.reportId])).toBe(1);
    expect(await count(contextA, "transcript_segments", "call_id = $2", [recent.callId])).toBe(1);
    expect(await count(contextA, "transcript_segments", "call_id = $2", [recentExpiredTranscript.callId])).toBe(0);
    expect(await count(contextA, "reports", "report_id = $2", [recentExpiredTranscript.reportId])).toBe(1);
    // Tenant B is untouched by tenant A's run.
    expect(await count(contextB, "reports", "report_id = $2", [oldInB.reportId])).toBe(1);

    const run = await database.withTenant(contextA, (client) =>
      client.query<{ actor: string; payload: Record<string, number> }>("SELECT actor, payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'retention_run'", [contextA.tenantId]),
    );
    expect(run.rows).toEqual([
      {
        actor: "system",
        payload: { transcripts_deleted: 2, reports_deleted: 1, tickets_deleted: 1, ticket_attempts_deleted: 1, notices_deleted: 1, calls_deleted: 2, idempotency_keys_deleted: 0 },
      },
    ]);
    const verification = await audit.verify(contextA);
    expect(verification.valid).toBe(true);
    // The finalized-report audit record of the deleted report is still in the chain.
    expect(await count(contextA, "audit_log", "call_id = $2", [expired.reportId])).toBe(1);

    const again = await service.purgeTenant(contextA);
    expect(again).toEqual({ transcripts: 0, reports: 0, tickets: 0, ticketAttempts: 0, notices: 0, calls: 0, idempotencyKeys: 0 });
  });

  it("expires idempotency keys (OQ-37): ticket_create keys with their ticket, other scopes after the report period, per tenant", async () => {
    const insertKey = "INSERT INTO idempotency_keys (tenant_id, scope, key, result, created_at) VALUES ($1, $2, $3, '{}'::jsonb, $4)";
    const keyOf = (reportId: string) => createHash("sha256").update(reportId).digest("hex");
    // Tenant B keeps reports 30 days.
    const oldReport = await seedReport(contextB, ago(40), ago(1));
    const newReport = await seedReport(contextB, ago(5), new Date(now + 5 * day));
    await ownerPool.query(insertKey, [contextB.tenantId, "ticket_create", keyOf(oldReport.reportId), ago(40)]);
    await ownerPool.query(insertKey, [contextB.tenantId, "ticket_create", keyOf(newReport.reportId), ago(5)]);
    await ownerPool.query(insertKey, [contextB.tenantId, "inbound_event", "evt.old.0001", ago(31)]);
    await ownerPool.query(insertKey, [contextB.tenantId, "usage_trigger", "spend.new.0001", ago(29)]);
    // Tenant A (2555 days): a 40-day-old key of another scope stays.
    await ownerPool.query(insertKey, [contextA.tenantId, "inbound_event", "evt.a.0001", ago(40)]);

    const counts = await service.purgeTenant(contextB);
    expect(counts.reports).toBeGreaterThanOrEqual(1);
    expect(counts.idempotencyKeys).toBe(2);
    expect(await count(contextB, "idempotency_keys", "key = $2", [keyOf(oldReport.reportId)])).toBe(0);
    expect(await count(contextB, "idempotency_keys", "key = $2", [keyOf(newReport.reportId)])).toBe(1);
    expect(await count(contextB, "idempotency_keys", "key = $2", ["evt.old.0001"])).toBe(0);
    expect(await count(contextB, "idempotency_keys", "key = $2", ["spend.new.0001"])).toBe(1);
    expect(await count(contextA, "idempotency_keys", "key = $2", ["evt.a.0001"])).toBe(1);

    const run = await database.withTenant(contextB, (client) =>
      client.query<{ payload: Record<string, number> }>("SELECT payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'retention_run' ORDER BY seq DESC LIMIT 1", [contextB.tenantId]),
    );
    expect(run.rows[0]?.payload["idempotency_keys_deleted"]).toBe(2);
    expect((await audit.verify(contextB)).valid).toBe(true);
  });

  it("refuses to purge another tenant's idempotency keys or to run without a tenant context", async () => {
    await expect(database.withTenant(contextA, (client) => client.query("SELECT purge_idempotency_keys($1)", [contextB.tenantId]))).rejects.toThrow(/does not match/);
    await expect(servicePool.query("SELECT purge_idempotency_keys($1)", [contextA.tenantId])).rejects.toThrow(/does not match/);
    // The service role still cannot delete idempotency keys directly.
    await expect(database.withTenant(contextA, (client) => client.query("DELETE FROM idempotency_keys WHERE tenant_id = $1", [contextA.tenantId]))).rejects.toThrow(/permission denied/);
  });
  it("uses each tenant's stored retention periods in the pass over every tenant", async () => {
    const past = await seedReport(contextB, ago(40), ago(1));
    const kept = await seedReport(contextB, ago(10), new Date(now + 5 * day));
    const result = await service.runOnce();
    expect(result.failed).toBe(0);
    expect(result.tenants).toBe(2);
    expect(await count(contextB, "reports", "report_id = $2", [past.reportId])).toBe(0);
    expect(await count(contextB, "reports", "report_id = $2", [kept.reportId])).toBe(1);
    expect((await audit.verify(contextB)).valid).toBe(true);
  });

  it("refuses another tenant's ID and a call without a tenant context", async () => {
    await expect(database.withTenant(contextA, (client) => client.query("SELECT * FROM purge_expired($1)", [contextB.tenantId]))).rejects.toThrow(/transaction tenant/);
    await expect(database.withTenant(contextA, (client) => client.query("SELECT * FROM delete_personal_data($1, $2)", [contextB.tenantId, workerToken]))).rejects.toThrow(
      /transaction tenant/,
    );
    await expect(database.withoutTenant((client) => client.query("SELECT * FROM purge_expired($1)", [contextA.tenantId]))).rejects.toThrow(/transaction tenant/);
  });

  it("gives the service role no direct delete on reports, calls, tickets or the audit log", async () => {
    for (const table of ["reports", "calls", "tickets", "ticket_attempts", "responder_notices", "audit_log"]) {
      await expect(database.withTenant(contextA, (client) => client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [contextA.tenantId]))).rejects.toThrow(/permission denied/);
    }
    await expect(database.withTenant(contextA, (client) => client.query("UPDATE audit_log SET actor = 'system' WHERE tenant_id = $1", [contextA.tenantId]))).rejects.toThrow(
      /permission denied/,
    );
  });

  it("deletes one person's personal values, employee row and transcripts, audited, and a repeat deletes nothing more", async () => {
    await database.withTenant(contextA, async (client) => {
      for (const [token, hash] of [
        [workerToken, "a".repeat(64)],
        [otherToken, "b".repeat(64)],
      ] as const) {
        await client.query("INSERT INTO employees (tenant_id, employee_token, employee_id_hash, active) VALUES ($1, $2, $3, true)", [contextA.tenantId, token, hash]);
        await client.query("INSERT INTO personal_data_map (tenant_id, token, kind, value) VALUES ($1, $2, 'display_name', 'Synthetic Person')", [contextA.tenantId, token]);
      }
    });
    // One call linked by the audit actor, one only by the stored ticket payload, one by another person.
    const byAudit = await seedReport(contextA, ago(5), new Date(now + 80 * day), workerToken);
    const byTicket = await seedReport(contextA, ago(5), new Date(now + 80 * day));
    await database.withTenant(contextA, (client) =>
      client.query("UPDATE tickets SET payload = $3 WHERE tenant_id = $1 AND report_id = $2", [contextA.tenantId, byTicket.reportId, JSON.stringify({ reporter_token: workerToken })]),
    );
    const other = await seedReport(contextA, ago(5), new Date(now + 80 * day), otherToken);

    const counts = await service.deletePersonalData(admin, contextA, workerToken);
    expect(counts).toEqual({ personalValues: 1, employees: 1, transcripts: 2 });
    expect(await count(contextA, "personal_data_map", "token = $2", [workerToken])).toBe(0);
    expect(await count(contextA, "employees", "employee_token = $2", [workerToken])).toBe(0);
    expect(await count(contextA, "transcript_segments", "call_id = ANY ($2)", [[byAudit.callId, byTicket.callId]])).toBe(0);
    expect(await count(contextA, "transcript_segments", "call_id = $2", [other.callId])).toBe(1);
    expect(await count(contextA, "personal_data_map", "token = $2", [otherToken])).toBe(1);
    expect(await count(contextA, "employees", "employee_token = $2", [otherToken])).toBe(1);
    // The safety record stays, linked only by the token.
    expect(await count(contextA, "reports", "report_id = $2", [byAudit.reportId])).toBe(1);

    const again = await service.deletePersonalData(admin, contextA, workerToken);
    expect(again).toEqual({ personalValues: 0, employees: 0, transcripts: 0 });
    const events = await database.withTenant(contextA, (client) =>
      client.query<{ actor: string; payload: Record<string, unknown> }>(
        "SELECT actor, payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'personal_data_deleted' ORDER BY seq",
        [contextA.tenantId],
      ),
    );
    expect(events.rows.map((row) => row.actor)).toEqual([adminToken, adminToken]);
    expect(events.rows[0]?.payload).toEqual({ subject_token: workerToken, personal_values_deleted: 1, employees_deleted: 1, transcripts_deleted: 2 });
    expect((await audit.verify(contextA)).valid).toBe(true);
  });

  it("denies the deletion to a role without retention.manage and to an admin of another tenant", async () => {
    const officer = { tenantId: contextA.tenantId, roles: ["compliance_officer"], subjectRef: adminToken };
    await expect(service.deletePersonalData(officer, contextA, otherToken)).rejects.toBeInstanceOf(ForbiddenError);
    const adminOfB = { tenantId: contextB.tenantId, roles: ["tenant_admin"], subjectRef: adminToken };
    await expect(service.deletePersonalData(adminOfB, contextA, otherToken)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.deletePersonalData(admin, contextA, "Synthetic Person")).rejects.toBeInstanceOf(ValidationError);
    expect(await count(contextA, "personal_data_map", "token = $2", [otherToken])).toBe(1);
    expect(await count(contextA, "employees", "employee_token = $2", [otherToken])).toBe(1);
  });
});
