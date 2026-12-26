// Database-backed tenant resolver (T-020). Requests are resolved only through resolve_tenant_by_account_sid,
// which returns one tenant for a verified Account SID; background work lists tenants through list_tenants
// (T-042). The stored config is validated on every read.
import { TenantUnresolvedError } from "../errors/index.js";
import type { ResolvedTenant, TenantResolverPort } from "../ports/tenant-resolver.js";
import { parseTenantConfig, type Region } from "../tenancy/config.js";
import { issueTenantContext } from "../tenancy/context.js";
import type { TenantDatabase } from "./db.js";

export class PostgresTenantResolver implements TenantResolverPort {
  constructor(private readonly database: TenantDatabase) {}

  async resolveByAccountSid(accountSid: string, correlationId: string): Promise<ResolvedTenant> {
    const row = await this.database.withoutTenant(async (client) => {
      const result = await client.query<{ tenant_id: string; tenant_ref: string; region: Region; config: unknown }>(
        "SELECT tenant_id, tenant_ref, region, config FROM resolve_tenant_by_account_sid($1)",
        [accountSid],
      );
      return result.rows[0];
    });
    if (row === undefined) throw new TenantUnresolvedError();
    return this.toResolved(row, correlationId, accountSid);
  }

  /**
   * Every tenant, for work that runs without an incoming request (the ticket retry worker, T-042). Uses only
   * list_tenants (migration 0003). A row whose config does not validate is skipped, not trusted.
   */
  async listTenants(correlationId: string): Promise<readonly ResolvedTenant[]> {
    const rows = await this.database.withoutTenant(async (client) => {
      const result = await client.query<{ tenant_id: string; tenant_ref: string; region: Region; config: unknown }>("SELECT tenant_id, tenant_ref, region, config FROM list_tenants()");
      return result.rows;
    });
    const tenants: ResolvedTenant[] = [];
    for (const row of rows) {
      try {
        tenants.push(this.toResolved(row, correlationId));
      } catch {
        // Invalid stored config: this tenant's tickets wait until its config is fixed.
      }
    }
    return tenants;
  }

  private toResolved(row: { tenant_id: string; tenant_ref: string; region: Region; config: unknown }, correlationId: string, accountSid?: string): ResolvedTenant {
    const config = parseTenantConfig(row.config);
    // The stored config must belong to its row, and, when resolving a request, to the verified Account SID.
    if (config.tenant_id !== row.tenant_id || (accountSid !== undefined && config.twilio_account_sid !== accountSid)) throw new TenantUnresolvedError();
    return {
      context: issueTenantContext({ tenantId: row.tenant_id, tenantRef: row.tenant_ref, region: row.region, correlationId }),
      config,
    };
  }
}
