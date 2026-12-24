import { TenantUnresolvedError } from "../../errors/index.js";
import type { ResolvedTenant, TenantResolverPort } from "../../ports/tenant-resolver.js";
import { parseTenantConfig, type TenantConfig } from "../../tenancy/config.js";
import { issueTenantContext } from "../../tenancy/context.js";

/** In-memory tenant resolver for tests and local runs. Every config is validated when added. */
export class InMemoryTenantResolver implements TenantResolverPort {
  private readonly bySid = new Map<string, TenantConfig>();

  constructor(rawConfigs: readonly unknown[]) {
    for (const raw of rawConfigs) {
      const config = parseTenantConfig(raw);
      if (this.bySid.has(config.twilio_account_sid)) throw new RangeError("duplicate Account SID in tenant configs");
      this.bySid.set(config.twilio_account_sid, config);
    }
  }

  resolveByAccountSid(accountSid: string, correlationId: string): Promise<ResolvedTenant> {
    const config = this.bySid.get(accountSid);
    if (config === undefined) return Promise.reject(new TenantUnresolvedError());
    const context = issueTenantContext({
      tenantId: config.tenant_id,
      tenantRef: config.tenant_ref,
      region: config.region,
      correlationId,
    });
    return Promise.resolve({ context, config });
  }
}
