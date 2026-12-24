// T-020 integration tests against a real local PostgreSQL (docker-compose.yml). They run only when
// SENTINEL_TEST_DATABASE_URL points at the local owner connection, for example
//   postgresql://sentinel_owner@127.0.0.1:55432/sentinelvoice_dev
// Each run recreates the sentinelvoice_test database. Data is synthetic. Default `npm test` skips them.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redactTranscript } from "../../src/domain/redact.js";
import { TenantUnresolvedError } from "../../src/errors/index.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { createRepositories } from "../../src/persistence/repositories.js";
import { PostgresTenantResolver } from "../../src/persistence/tenant-resolver.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { demoSidA, demoSidB, demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test";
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

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const configA = parseTenantConfig(demoTenantConfig());
const configB = parseTenantConfig(demoTenantConfigB());
const contextA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const contextB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });
const callA = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const callB = "2b3c4d5e-6f70-4b2c-9d3e-4f5a6b7c8d9e";
const reportA = "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b";
const at = new Date("2027-01-02T10:00:00.000Z");

describe.skipIf(adminUrl === undefined)("PostgreSQL persistence (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, migrations);
    for (const config of [configA, configB]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 4 });
    database = new TenantDatabase(servicePool);
  });

  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  it("applies migrations once and skips them on a second run", async () => {
    const second = await runMigrations(ownerPool, migrations);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(readdirSync(migrations).filter((name) => name.endsWith(".sql")).map((name) => name.slice(0, -4)).sort());
  });

  it("connects the service as a role that cannot bypass row-level security", async () => {
    const result = await servicePool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
    );
    expect(result.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("stores and reads data only inside the caller's tenant through the repositories", async () => {
    const repositories = createRepositories(database);
    await repositories.calls.create(contextA, { callId: callA, callSid: "CALLDEMO-A", startedAt: at });
    await repositories.calls.create(contextB, { callId: callB, callSid: "CALLDEMO-B", startedAt: at });
    await repositories.reports.save(
      contextA,
      { reportId: reportA, callId: callA, version: 1, slots: { location: "Bay 4" }, severityLevel: "S4", matrixVersion: "1.0.0", reviewFlag: false },
      at,
    );
    expect((await repositories.calls.get(contextA, callA))?.callId).toBe(callA);
    expect(await repositories.calls.get(contextA, callB)).toBeUndefined();
    expect(await repositories.calls.get(contextB, callA)).toBeUndefined();
    expect(await repositories.reports.get(contextB, reportA)).toBeUndefined();
    expect(await repositories.calls.finish(contextA, callB, "Completed", at)).toBe(false);
    expect((await repositories.calls.get(contextB, callB))?.finalState).toBeNull();
  });

  it("hides every row from raw queries with no tenant setting or another tenant's setting", async () => {
    const none = await servicePool.query("SELECT count(*)::int AS n FROM calls");
    expect(none.rows[0]).toEqual({ n: 0 });
    const asB = await database.withTenant(contextB, (client) => client.query<{ n: number }>("SELECT count(*)::int AS n FROM calls WHERE call_id = $1", [callA]));
    expect(asB.rows[0]).toEqual({ n: 0 });
    const tenantsSeenByA = await database.withTenant(contextA, (client) => client.query<{ tenant_id: string }>("SELECT tenant_id FROM tenants"));
    expect(tenantsSeenByA.rows.map((row) => row.tenant_id)).toEqual([contextA.tenantId]);
  });

  it("rejects writes of another tenant's rows", async () => {
    await expect(
      database.withTenant(contextA, (client) =>
        client.query("INSERT INTO calls (tenant_id, call_id, call_sid_hash, correlation_id, started_at) VALUES ($1, $2, $3, $4, $5)", [
          contextB.tenantId,
          "3c4d5e6f-7081-4c3d-8e4f-5a6b7c8d9e0f",
          "a".repeat(64),
          correlationId,
          at,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
    const update = await database.withTenant(contextA, (client) => client.query("UPDATE calls SET final_state = 'Failed' WHERE call_id = $1", [callB]));
    expect(update.rowCount).toBe(0);
  });

  it("refuses a report that points at another tenant's call", async () => {
    const repositories = createRepositories(database);
    await expect(
      repositories.reports.save(
        contextA,
        { reportId: "4d5e6f70-8192-4d4e-9f5a-6b7c8d9e0f1a", callId: callB, version: 1, slots: {}, severityLevel: null, matrixVersion: null, reviewFlag: false },
        at,
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it("does not let the service turn row security off", async () => {
    const client = await servicePool.connect();
    try {
      await client.query("SET row_security = off");
      await expect(client.query("SELECT count(*) FROM calls")).rejects.toThrow(/row-level security/);
    } finally {
      // Return the connection with the setting still off: withTenant must undo it (pool hygiene).
      client.release();
    }
    const repositories = createRepositories(database);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect((await repositories.calls.get(contextA, callA))?.callId).toBe(callA);
    }
  });

  it("makes the audit log insert-only for the service", async () => {
    await database.withTenant(contextA, (client) =>
      client.query(
        "INSERT INTO audit_log (tenant_id, seq, call_id, correlation_id, event_type, event_key, actor, payload, created_at, prev_hash, hash) VALUES ($1, 1, $2, $3, 'call_start', '1', 'system', '{}', $4, $5, $6)",
        [contextA.tenantId, callA, correlationId, at, "0".repeat(64), "b".repeat(64)],
      ),
    );
    await expect(database.withTenant(contextA, (client) => client.query("UPDATE audit_log SET actor = 'x'"))).rejects.toThrow(/permission denied/);
    await expect(database.withTenant(contextA, (client) => client.query("DELETE FROM audit_log"))).rejects.toThrow(/permission denied/);
    await expect(servicePool.query("SELECT * FROM schema_migrations")).rejects.toThrow(/permission denied/);
  });

  it("stores only redacted transcript text", async () => {
    const repositories = createRepositories(database);
    const redacted = redactTranscript("Jane Doe called from +15005550106 with ID 0427", ["Jane Doe"]).text;
    await repositories.transcripts.append(contextA, { callId: callA, seq: 1, text: redacted, at, expiresAt: new Date("2027-04-02T10:00:00.000Z") });
    expect(await repositories.transcripts.list(contextA, callA)).toEqual([{ seq: 1, text: "[name] called from [phone] with ID [id]" }]);
    expect(await repositories.transcripts.list(contextB, callA)).toEqual([]);
    // @ts-expect-error a plain string is not RedactedText, so unredacted text cannot be stored
    void repositories.transcripts.append(contextA, { callId: callA, seq: 2, text: "raw text", at, expiresAt: at }).catch(() => undefined);
  });

  it("resolves tenants by Account SID through the definer function only", async () => {
    const resolver = new PostgresTenantResolver(database);
    expect((await resolver.resolveByAccountSid(demoSidA, correlationId)).context.tenantRef).toBe(configA.tenant_ref);
    expect((await resolver.resolveByAccountSid(demoSidB, correlationId)).context.region).toBe("EU");
    await expect(resolver.resolveByAccountSid(`AC${"f".repeat(32)}`, correlationId)).rejects.toBeInstanceOf(TenantUnresolvedError);
  });
});
