// Database-backed tenant resolver (T-020). Uses only the resolve_tenant_by_account_sid function, which
// returns one tenant for a verified Account SID. The stored config is validated on every read.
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
    const config = parseTenantConfig(row.config);
    if (config.tenant_id !== row.tenant_id || config.twilio_account_sid !== accountSid) throw new TenantUnresolvedError();
    return {
      context: issueTenantContext({ tenantId: row.tenant_id, tenantRef: row.tenant_ref, region: row.region, correlationId }),
      config,
    };
  }
}
