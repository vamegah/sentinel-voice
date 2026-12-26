// Retention pass CLI (T-044). Build first (`npm run build`), then run `npm run retention:run`.
// Environment:
//   SENTINEL_SERVICE_DATABASE_URL  service-role connection; each tenant is purged under its own context
// Runs the same pass as the service's hourly loop (src/persistence/retention.ts): expired data is deleted
// through purge_expired and each tenant's run is audited. Prints tenant tokens and counts only.
// Exits 0 when every tenant ran, 1 when any tenant failed, 2 on a usage or connection error.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { systemClock } from "../src/adapters/system/clock.js";
import { uuidIds } from "../src/adapters/system/id.js";
import { createLogger } from "../src/observability/log.js";
import { PostgresAuditStore } from "../src/persistence/audit.js";
import { TenantDatabase } from "../src/persistence/db.js";
import { PostgresRetention, RetentionService } from "../src/persistence/retention.js";
import { PostgresTenantResolver } from "../src/persistence/tenant-resolver.js";

async function main(): Promise<number> {
  const serviceUrl = process.env["SENTINEL_SERVICE_DATABASE_URL"];
  if (serviceUrl === undefined) {
    process.stderr.write("SV-RETENTION-001 Set SENTINEL_SERVICE_DATABASE_URL.\n");
    return 2;
  }
  const pool = new pg.Pool({ connectionString: serviceUrl, max: 2 });
  try {
    const database = new TenantDatabase(pool);
    const service = new RetentionService({
      store: new PostgresRetention(database),
      audit: new PostgresAuditStore(database, systemClock),
      ids: uuidIds,
      logger: createLogger({ level: "info", clock: systemClock, correlationId: randomUUID() }),
      tenants: () => new PostgresTenantResolver(database).listTenants(randomUUID()),
    });
    const result = await service.runOnce();
    process.stdout.write(`retention: tenants=${String(result.tenants)} failed=${String(result.failed)} deleted=${String(result.deleted)}\n`);
    return result.failed === 0 ? 0 : 1;
  } catch {
    process.stderr.write("SV-RETENTION-002 The retention pass could not run (connection or query failed).\n");
    return 2;
  } finally {
    await pool.end().catch(() => undefined);
  }
}
process.exitCode = await main();
