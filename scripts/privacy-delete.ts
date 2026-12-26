// Personal-data deletion CLI (T-044, decision 0007). Build first (`npm run build`), then run
//   npm run privacy:delete -- --tenant <tenant token> --token <person token> --actor <admin token>
// Environment:
//   SENTINEL_SERVICE_DATABASE_URL  service-role connection; the deletion runs under the tenant's context
// Deletes the person's personal values, employee row and redacted transcripts through delete_personal_data
// and audits it as personal_data_deleted with the actor's token. The operator who runs this already holds
// database credentials; the actor is recorded as a Tenant Admin of that tenant and is not otherwise checked
// here. The dashboard function (M4) takes the admin from a verified session instead.
// Prints tokens and counts only. Exits 0 on success, 2 on a usage or connection error or an unknown tenant.
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import pg from "pg";
import { systemClock } from "../src/adapters/system/clock.js";
import { uuidIds } from "../src/adapters/system/id.js";
import { createLogger } from "../src/observability/log.js";
import { PostgresAuditStore } from "../src/persistence/audit.js";
import { TenantDatabase } from "../src/persistence/db.js";
import { PostgresRetention, RetentionService } from "../src/persistence/retention.js";
import { PostgresTenantResolver } from "../src/persistence/tenant-resolver.js";

const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;

async function main(): Promise<number> {
  let values: { tenant?: string; token?: string; actor?: string };
  try {
    values = parseArgs({ options: { tenant: { type: "string" }, token: { type: "string" }, actor: { type: "string" } }, strict: true }).values;
  } catch {
    values = {};
  }
  const { tenant, token, actor } = values;
  if (tenant === undefined || token === undefined || actor === undefined || ![tenant, token, actor].every((value) => tokenPattern.test(value))) {
    process.stderr.write("SV-PRIVACY-001 Usage: --tenant <tok_...> --token <tok_...> --actor <tok_...>\n");
    return 2;
  }
  const serviceUrl = process.env["SENTINEL_SERVICE_DATABASE_URL"];
  if (serviceUrl === undefined) {
    process.stderr.write("SV-PRIVACY-001 Set SENTINEL_SERVICE_DATABASE_URL.\n");
    return 2;
  }
  const pool = new pg.Pool({ connectionString: serviceUrl, max: 2 });
  try {
    const database = new TenantDatabase(pool);
    const found = (await new PostgresTenantResolver(database).listTenants(randomUUID())).find((entry) => entry.context.tenantRef === tenant);
    if (found === undefined) {
      process.stderr.write("SV-PRIVACY-002 No tenant has that token.\n");
      return 2;
    }
    const service = new RetentionService({
      store: new PostgresRetention(database),
      audit: new PostgresAuditStore(database, systemClock),
      ids: uuidIds,
      logger: createLogger({ level: "info", clock: systemClock, correlationId: found.context.correlationId }),
    });
    const counts = await service.deletePersonalData({ tenantId: found.context.tenantId, roles: ["tenant_admin"], subjectRef: actor }, found.context, token);
    process.stdout.write(
      `deleted: personal_values=${String(counts.personalValues)} employees=${String(counts.employees)} transcripts=${String(counts.transcripts)}\n`,
    );
    return 0;
  } catch {
    process.stderr.write("SV-PRIVACY-003 The deletion could not run (connection or query failed).\n");
    return 2;
  } finally {
    await pool.end().catch(() => undefined);
  }
}
process.exitCode = await main();
