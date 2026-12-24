// T-021 integration: the PostgreSQL idempotency store against the local database (decision 0003).
// Runs only when SENTINEL_TEST_DATABASE_URL is set. Uses its own database so it can run beside other suites.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { PostgresIdempotency } from "../../src/persistence/idempotency.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";
import { idempotencyContract } from "../shared/idempotency-contract.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_idempotency";
const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const configA = parseTenantConfig(demoTenantConfig());
const configB = parseTenantConfig(demoTenantConfigB());
const tenantA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const tenantB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });

function urlFor(database: string, user?: string): string {
  const parsed = new URL(adminUrl ?? "postgresql://localhost/x");
  parsed.pathname = `/${database}`;
  if (user !== undefined) parsed.username = user;
  return parsed.toString();
}

describe.skipIf(adminUrl === undefined)("PostgresIdempotency (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let store: PostgresIdempotency;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: urlFor(testDatabase), max: 1 });
    await runMigrations(ownerPool, join(process.cwd(), "db", "migrations"));
    for (const config of [configA, configB]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: urlFor(testDatabase, "sentinel_app"), max: 8 });
    store = new PostgresIdempotency(new TenantDatabase(servicePool), new FakeClock());
  });

  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  idempotencyContract(() => store, tenantA, tenantB, "pg");
});
