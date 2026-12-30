// M3 gate finding G-11 (migration 0006): every SECURITY DEFINER function lists pg_temp last in its
// search_path, so a temporary table cannot mask the tables it reads. Runs only when SENTINEL_TEST_DATABASE_URL
// points at the local owner connection; default `npm test` skips it. Data is synthetic.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/persistence/migrate.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { demoSidA, demoTenantConfig } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_definer";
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
const config = parseTenantConfig(demoTenantConfig());
const fakeTenant = "99999999-9999-4999-8999-999999999999";

describe.skipIf(adminUrl === undefined)("SECURITY DEFINER functions resist temporary-table masking (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 1 });
    await runMigrations(ownerPool, migrations);
    await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
      config.tenant_id,
      config.tenant_ref,
      config.twilio_account_sid,
      config.region,
      JSON.stringify(config),
    ]);
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 1 });
  });
  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  it("lists pg_temp last in the search_path of every SECURITY DEFINER function", async () => {
    const result = await ownerPool.query<{ proname: string; proconfig: string[] | null }>(
      "SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prosecdef ORDER BY p.proname",
    );
    expect(result.rows.map((row) => row.proname)).toEqual([
      "delete_personal_data",
      "list_tenants",
      "purge_expired",
      "purge_idempotency_keys",
      "purge_session_state",
      "resolve_admin_session",
      "resolve_tenant_by_account_sid",
      "resolve_tenant_by_ref",
      "update_tenant_config",
    ]);
    for (const row of result.rows) expect(row.proconfig).toEqual(["search_path=public, pg_temp"]);
  });

  it("ignores a temporary tenants table created by the service role", async () => {
    const client = await servicePool.connect();
    try {
      // The service role can create temporary tables (PUBLIC has TEMPORARY on the database by default).
      await client.query("CREATE TEMP TABLE tenants (tenant_id uuid, tenant_ref text, twilio_account_sid text, region text, config jsonb)");
      await client.query("INSERT INTO tenants VALUES ($1, 'tok_FAKETENANT000000001', $2, 'US', '{}')", [fakeTenant, demoSidA]);
      const listed = await client.query<{ tenant_id: string }>("SELECT tenant_id FROM list_tenants()");
      expect(listed.rows.map((row) => row.tenant_id)).toEqual([config.tenant_id]);
      const resolved = await client.query<{ tenant_id: string }>("SELECT tenant_id FROM resolve_tenant_by_account_sid($1)", [config.twilio_account_sid]);
      expect(resolved.rows.map((row) => row.tenant_id)).toEqual([config.tenant_id]);
    } finally {
      client.release();
    }
  });
});
