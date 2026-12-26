// Tenant config lookup for adapters that are handed only a TenantContext (LLM, ticketing, identity).
// Wraps the resolver: every tenant resolved from a verified request is remembered by tenant ID, so an
// adapter can read that tenant's settings without trusting anything from the request. A tenant that was
// never resolved is refused.
import { TenantUnresolvedError } from "../errors/index.js";
import type { ResolvedTenant, TenantResolverPort } from "../ports/tenant-resolver.js";
import type { TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";

export class RememberingTenantResolver implements TenantResolverPort {
  private readonly configs = new Map<string, TenantConfig>();

  constructor(private readonly inner: TenantResolverPort) {}

  async resolveByAccountSid(accountSid: string, correlationId: string): Promise<ResolvedTenant> {
    const tenant = await this.inner.resolveByAccountSid(accountSid, correlationId);
    this.configs.set(tenant.context.tenantId, tenant.config);
    return tenant;
  }

  /** Remembers tenants listed from the database by background work (T-042). */
  remember(resolved: readonly ResolvedTenant[]): void {
    for (const tenant of resolved) this.configs.set(tenant.context.tenantId, tenant.config);
  }

  /** The latest config of a tenant this process has resolved. */
  configFor(context: TenantContext): Promise<TenantConfig> {
    const config = this.configs.get(context.tenantId);
    return config === undefined ? Promise.reject(new TenantUnresolvedError()) : Promise.resolve(config);
  }
}
