// First Tenant Admin for a tenant's dashboard (T-051, decision 0013 E). Build first (`npm run build`), then:
//   npm run admin:grant -- --tenant <tenant token> --list               users who have signed in, with roles
//   npm run admin:grant -- --tenant <tenant token> --user <user token>  make that user the first Tenant Admin
// Environment: SENTINEL_SERVICE_DATABASE_URL (service-role connection). The grant works only while the tenant has
// no Tenant Admin; after that, admins assign roles in the dashboard. It is audited as config_change with actor
// system. Prints tokens and roles only. Exits 0 on success, 1 when refused, 2 on a usage or connection error.
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import pg from "pg";
import { systemClock } from "../src/adapters/system/clock.js";
import { PostgresAdminStore } from "../src/persistence/admin.js";
import { PostgresAuditStore } from "../src/persistence/audit.js";
import { TenantDatabase } from "../src/persistence/db.js";
import { PostgresSsoStates } from "../src/persistence/sso.js";

const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;
const usage = "SV-ADMIN-001 Usage: --tenant <tok_...> (--list | --user <tok_...>)\n";

async function main(): Promise<number> {
  let values: { tenant?: string; user?: string; list?: boolean };
  try {
    values = parseArgs({ options: { tenant: { type: "string" }, user: { type: "string" }, list: { type: "boolean" } }, strict: true }).values;
  } catch {
    process.stderr.write(usage);
    return 2;
  }
  const { tenant, user, list } = values;
  if (tenant === undefined || !tokenPattern.test(tenant) || (list === true) === (user !== undefined) || (user !== undefined && !tokenPattern.test(user))) {
    process.stderr.write(usage);
    return 2;
  }
  const serviceUrl = process.env["SENTINEL_SERVICE_DATABASE_URL"];
  if (serviceUrl === undefined) {
    process.stderr.write("SV-ADMIN-001 Set SENTINEL_SERVICE_DATABASE_URL.\n");
    return 2;
  }
  const pool = new pg.Pool({ connectionString: serviceUrl, max: 2 });
  try {
    const database = new TenantDatabase(pool);
    const resolved = await new PostgresSsoStates(database, systemClock).resolveTenantByRef(tenant, randomUUID());
    if (resolved === undefined) {
      process.stderr.write("SV-ADMIN-002 No tenant has that token.\n");
      return 2;
    }
    const store = new PostgresAdminStore(database);
    if (list === true) {
      for (const entry of await store.listUsers(resolved.context, undefined, 100)) {
        process.stdout.write(`${entry.userRef} roles=${entry.roles.length === 0 ? "none" : entry.roles.join(",")} created=${entry.createdAt.toISOString()}\n`);
      }
      return 0;
    }
    const result = await store.grantFirstAdmin(resolved.context, user ?? "");
    if (result !== "granted") {
      process.stdout.write(result === "not_found" ? "refused: no such user in this tenant (they must sign in once first)\n" : "refused: the tenant already has a Tenant Admin\n");
      return 1;
    }
    await new PostgresAuditStore(database, systemClock).append(resolved.context, {
      eventType: "config_change",
      eventKey: `first-admin.${randomUUID()}`,
      actor: "system",
      payload: { change: "first_admin", user_ref: user ?? "" },
    });
    process.stdout.write(`granted: ${user ?? ""} is now a Tenant Admin\n`);
    return 0;
  } catch {
    process.stderr.write("SV-ADMIN-003 The command could not run (connection or query failed).\n");
    return 2;
  } finally {
    await pool.end().catch(() => undefined);
  }
}
process.exitCode = await main();
