// Verifies the audit chain of every tenant (T-022). Used by scripts/verify-audit.ts. Each chain is also checked
// against that tenant's sealed segments (threat-model F-06), so removed sealed records are reported.
// The owner connection only lists tenants (the tenants table is not FORCE RLS); each chain is then read
// through the service role with that tenant's context, so verification goes through the same RLS path.
import type pg from "pg";
import type { AnchoredVerification } from "../domain/audit-chain.js";
import type { ClockPort } from "../ports/clock.js";
import type { Region } from "../tenancy/config.js";
import { issueTenantContext } from "../tenancy/context.js";
import { PostgresAuditStore } from "./audit.js";
import type { TenantDatabase } from "./db.js";
import { PostgresSegmentLedger } from "./seal.js";

export interface TenantVerification {
  readonly tenantRef: string;
  readonly result: AnchoredVerification;
}

export async function verifyAllTenants(
  ownerPool: pg.Pool,
  serviceDatabase: TenantDatabase,
  clock: ClockPort,
  correlationId: string,
): Promise<TenantVerification[]> {
  const tenants = await ownerPool.query<{ tenant_id: string; tenant_ref: string; region: Region }>(
    "SELECT tenant_id, tenant_ref, region FROM tenants ORDER BY tenant_ref",
  );
  const store = new PostgresAuditStore(serviceDatabase, clock);
  const ledger = new PostgresSegmentLedger(serviceDatabase);
  const results: TenantVerification[] = [];
  for (const tenant of tenants.rows) {
    const context = issueTenantContext({ tenantId: tenant.tenant_id, tenantRef: tenant.tenant_ref, region: tenant.region, correlationId });
    const seals = (await ledger.list(context)).map((segment) => ({ lastSeq: segment.lastSeq, lastHash: segment.lastHash }));
    results.push({ tenantRef: tenant.tenant_ref, result: await store.verifyAnchored(context, seals) });
  }
  return results;
}

/** One line per tenant; tokens only, no tenant IDs or data. Exit code 0 when every chain is valid. */
export function formatVerification(results: readonly TenantVerification[]): { text: string; exitCode: number } {
  const lines = results.map(({ tenantRef, result }) =>
    result.valid ? `OK      ${tenantRef} records=${String(result.records)} unsealed=${String(result.unsealedRecords)}` : `BROKEN  ${tenantRef} at_seq=${String(result.brokenAtSeq)} reason=${result.reason}`,
  );
  const broken = results.filter(({ result }) => !result.valid).length;
  lines.push(broken === 0 ? `audit verify: ${String(results.length)} tenant chain(s) valid` : `audit verify: ${String(broken)} broken chain(s)`);
  return { text: lines.join("\n"), exitCode: broken === 0 ? 0 : 1 };
}
