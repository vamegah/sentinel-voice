// Audit chain verifier CLI (T-022). Build first (`npm run build`), then run `npm run audit:verify`.
// Environment:
//   SENTINEL_OWNER_DATABASE_URL    owner connection, used only to list tenants
//   SENTINEL_SERVICE_DATABASE_URL  service-role connection, used to read each tenant's chain under RLS
// Prints one line per tenant (tokens only) and exits 0 when every chain is valid, 1 when any is broken,
// 2 on a usage or connection error. Never prints connection strings.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { systemClock } from "../src/adapters/system/clock.js";
import { formatVerification, verifyAllTenants } from "../src/persistence/audit-verify.js";
import { TenantDatabase } from "../src/persistence/db.js";

async function main(): Promise<number> {
  const ownerUrl = process.env["SENTINEL_OWNER_DATABASE_URL"];
  const serviceUrl = process.env["SENTINEL_SERVICE_DATABASE_URL"];
  if (ownerUrl === undefined || serviceUrl === undefined) {
    process.stderr.write("SV-AUDIT-001 Set SENTINEL_OWNER_DATABASE_URL and SENTINEL_SERVICE_DATABASE_URL.\n");
    return 2;
  }
  const ownerPool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  const servicePool = new pg.Pool({ connectionString: serviceUrl, max: 2 });
  try {
    const results = await verifyAllTenants(ownerPool, new TenantDatabase(servicePool), systemClock, randomUUID());
    const { text, exitCode } = formatVerification(results);
    process.stdout.write(`${text}\n`);
    return exitCode;
  } catch {
    process.stderr.write("SV-AUDIT-002 Audit verification could not run (connection or query failed).\n");
    return 2;
  } finally {
    await Promise.allSettled([ownerPool.end(), servicePool.end()]);
  }
}

process.exitCode = await main();
