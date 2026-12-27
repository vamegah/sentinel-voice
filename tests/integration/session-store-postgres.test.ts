// R-20: the shared SessionStorePort contract against PostgresSessionStore on the local PostgreSQL
// (decision 0003), as the service role under row-level security. Also checks what the contract cannot see
// from the port: the service role cannot delete session rows or read another tenant's rows directly, and
// purge_session_state removes only the caller's expired rows. Runs only when SENTINEL_TEST_DATABASE_URL is set.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { PostgresSessionStore } from "../../src/adapters/session/postgres.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";
import { sessionStoreContract } from "../shared/session-store-contract.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_session_store";
const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const configA = parseTenantConfig(demoTenantConfig());
const configB = parseTenantConfig(demoTenantConfigB());
const tenantA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const tenantB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });
const tables = ["session_calls", "session_events", "session_counters", "session_slots", "session_flags"];

function withDatabase(url: string, database: string, user?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}

describe.skipIf(adminUrl === undefined)("PostgresSessionStore (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, join(process.cwd(), "db", "migrations"));
    const insertTenant = "INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)";
    for (const config of [configA, configB]) {
      await ownerPool.query(insertTenant, [config.tenant_id, config.tenant_ref, config.twilio_account_sid, config.region, JSON.stringify(config)]);
    }
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 6 });
    database = new TenantDatabase(servicePool);
  });

  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  sessionStoreContract("PostgresSessionStore", {
    create: async () => {
      for (const table of tables) await ownerPool.query(`TRUNCATE ${table}`);
      const clock = new FakeClock("2027-01-02T10:00:00.000Z");
      return { a: new PostgresSessionStore(database, clock), b: new PostgresSessionStore(database, clock), clock };
    },
    tenantA,
    tenantB,
  });

  it("gives the service role no DELETE on session tables and no view of another tenant's rows", async () => {
    const store = new PostgresSessionStore(database, new FakeClock());
    await store.setFlag(tenantA, "idlock:abc", 900);
    for (const table of tables) {
      await expect(database.withTenant(tenantA, (client) => client.query(`DELETE FROM ${table}`))).rejects.toMatchObject({ code: "42501" });
    }
    const seenByB = await database.withTenant(tenantB, (client) => client.query("SELECT count(*)::int AS n FROM session_flags"));
    expect(seenByB.rows[0]).toEqual({ n: 0 });
    await expect(
      database.withTenant(tenantB, (client) => client.query("INSERT INTO session_flags (tenant_id, flag_key, expires_at) VALUES ($1, 'x', now())", [tenantA.tenantId])),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("purges only the caller's expired rows, and refuses another tenant's ID", async () => {
    for (const table of tables) await ownerPool.query(`TRUNCATE ${table}`);
    const past = new PostgresSessionStore(database, new FakeClock("2020-01-01T00:00:00.000Z"));
    const present = new PostgresSessionStore(database, new FakeClock());
    await past.setFlag(tenantA, "old", 60);
    await past.setFlag(tenantB, "old", 60);
    await present.setFlag(tenantA, "fresh", 3600);
    expect(await present.purgeExpired(tenantA)).toBe(1);
    const left = await ownerPool.query<{ tenant_id: string; flag_key: string }>("SELECT tenant_id, flag_key FROM session_flags ORDER BY tenant_id, flag_key");
    expect(left.rows).toEqual(
      [
        { tenant_id: tenantA.tenantId, flag_key: "fresh" },
        { tenant_id: tenantB.tenantId, flag_key: "old" },
      ].sort((x, y) => x.tenant_id.localeCompare(y.tenant_id)),
    );
    await expect(database.withTenant(tenantA, (client) => client.query("SELECT purge_session_state($1)", [tenantB.tenantId]))).rejects.toMatchObject({ code: "42501" });
  });
});
