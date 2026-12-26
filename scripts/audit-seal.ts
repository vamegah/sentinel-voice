// Sealed audit export CLI (T-045, decision 0008). Build first (`npm run build`), then run
//   npm run audit:seal                          seal full segments for every tenant with a regional bucket
//   npm run audit:seal -- --tenant <tok_...> --partial   also seal that tenant's remaining records now
// Environment: SENTINEL_SERVICE_DATABASE_URL (service-role connection), the SENTINEL_AUDIT_SEAL_* settings
// (docs/operations.md) and AWS credentials from the standard chain (never in the repository).
// Prints tenant tokens and counts only. A segment is reported as lock-verified only after the bucket and
// object checks passed (D-06). Exits 0 on success, 1 if a tenant failed, 2 on a usage or connection error.
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import pg from "pg";
import { systemClock } from "../src/adapters/system/clock.js";
import { loadConfig } from "../src/config/index.js";
import { createLogger } from "../src/observability/log.js";
import { PostgresAuditStore } from "../src/persistence/audit.js";
import { TenantDatabase } from "../src/persistence/db.js";
import { PostgresSegmentLedger, SealService } from "../src/persistence/seal.js";
import { S3SealStore } from "../src/persistence/seal-s3.js";
import { PostgresTenantResolver } from "../src/persistence/tenant-resolver.js";
import type { SealStorePort } from "../src/ports/seal-store.js";
import type { Region } from "../src/tenancy/config.js";

const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;

async function main(): Promise<number> {
  let values: { tenant?: string; partial?: boolean };
  try {
    values = parseArgs({ options: { tenant: { type: "string" }, partial: { type: "boolean" } }, strict: true }).values;
  } catch {
    process.stderr.write("SV-SEAL-001 Usage: [--tenant <tok_...> [--partial]]\n");
    return 2;
  }
  if ((values.tenant !== undefined && !tokenPattern.test(values.tenant)) || (values.partial === true && values.tenant === undefined)) {
    process.stderr.write("SV-SEAL-001 Usage: [--tenant <tok_...> [--partial]]\n");
    return 2;
  }
  const serviceUrl = process.env["SENTINEL_SERVICE_DATABASE_URL"];
  if (serviceUrl === undefined) {
    process.stderr.write("SV-SEAL-001 Set SENTINEL_SERVICE_DATABASE_URL.\n");
    return 2;
  }
  let settings: ReturnType<typeof loadConfig>["auditSeal"];
  try {
    // Only the seal settings are used; the other required service variables get harmless placeholders.
    settings = loadConfig({ ...process.env, SENTINEL_PUBLIC_BASE_URL: "https://seal.invalid", DATABASE_URL: serviceUrl, TAC_ANALYTICS_DISABLED: "true" }).auditSeal;
  } catch {
    process.stderr.write("SV-SEAL-001 A SENTINEL_AUDIT_SEAL_* setting is invalid.\n");
    return 2;
  }
  const stores = new Map<Region, SealStorePort>();
  for (const [region, target] of Object.entries(settings.targets) as [Region, { awsRegion: string; bucket: string }][]) {
    stores.set(region, S3SealStore.create(target, settings.expectedBucketOwner));
  }
  if (stores.size === 0) {
    process.stderr.write("SV-SEAL-001 No bucket configured (SENTINEL_AUDIT_SEAL_US, _EU or _APAC).\n");
    return 2;
  }
  const pool = new pg.Pool({ connectionString: serviceUrl, max: 2 });
  try {
    const database = new TenantDatabase(pool);
    const ledger = new PostgresSegmentLedger(database);
    const audit = new PostgresAuditStore(database, systemClock);
    const tenants = await new PostgresTenantResolver(database).listTenants(randomUUID());
    const selected = values.tenant === undefined ? tenants : tenants.filter((entry) => entry.context.tenantRef === values.tenant);
    if (selected.length === 0) {
      process.stderr.write("SV-SEAL-002 No tenant has that token.\n");
      return 2;
    }
    const service = new SealService({
      ledger,
      records: audit,
      storeFor: (region) => stores.get(region),
      audit,
      clock: systemClock,
      logger: createLogger({ level: "info", clock: systemClock, correlationId: randomUUID() }),
      settings,
    });
    let failed = 0;
    for (const tenant of selected) {
      try {
        const result = await service.sealTenant(tenant.context, { partial: values.partial === true });
        const rows = await ledger.list(tenant.context);
        const verified = rows.filter((row) => row.status === "lock_verified").length;
        process.stdout.write(
          `${tenant.context.tenantRef}: ${result.skipped === "no_bucket" ? "no bucket for its region" : `sealed=${String(result.sealed)}`} segments=${String(rows.length)} lock_verified=${String(verified)}\n`,
        );
      } catch {
        failed += 1;
        process.stdout.write(`${tenant.context.tenantRef}: failed\n`);
      }
    }
    return failed === 0 ? 0 : 1;
  } catch {
    process.stderr.write("SV-SEAL-003 The seal could not run (connection or query failed).\n");
    return 2;
  } finally {
    await pool.end().catch(() => undefined);
  }
}
process.exitCode = await main();
