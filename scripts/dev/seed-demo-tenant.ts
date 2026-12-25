// Writes the synthetic demo tenant into the local database (decision 0005). Run after `npm run build`:
//   npm run seed:demo
// Environment (.env.local): SENTINEL_OWNER_DATABASE_URL (owner connection that may run migrations) and the
// SENTINEL_DEMO_* and SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY variables. Prints the tenant prefix line to put in
// SENTINEL_TENANT_SECRET_PREFIXES. Never prints connection strings, SIDs, numbers or the employee ID.
import { join } from "node:path";
import pg from "pg";
import { ConfigError } from "../../src/errors/index.js";
import { formatConfigError } from "../../src/config/index.js";
import { DEMO_SECRET_PREFIX, DEMO_TENANT_ID, buildDemoTenant, seedDemoTenant } from "../../src/server/demo-tenant.js";

async function main(): Promise<number> {
  const ownerUrl = process.env["SENTINEL_OWNER_DATABASE_URL"];
  if (ownerUrl === undefined || ownerUrl.trim() === "") {
    process.stderr.write("SV-SEED-001 Set SENTINEL_OWNER_DATABASE_URL.\n");
    return 2;
  }
  let tenant;
  try {
    tenant = buildDemoTenant(process.env);
  } catch (error) {
    process.stderr.write(error instanceof ConfigError ? `${formatConfigError(error)}\n` : "SV-SEED-002 Demo tenant is invalid.\n");
    return 2;
  }
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await seedDemoTenant(pool, join(process.cwd(), "db", "migrations"), tenant);
    process.stdout.write(`Demo tenant written. Set SENTINEL_TENANT_SECRET_PREFIXES=${DEMO_TENANT_ID}=${DEMO_SECRET_PREFIX}\n`);
    return 0;
  } catch {
    process.stderr.write("SV-SEED-003 Seeding failed (connection, migration or write).\n");
    return 1;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
