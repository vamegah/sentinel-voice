import type { TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";

export interface ResolvedTenant {
  readonly context: TenantContext;
  readonly config: TenantConfig;
}

/**
 * Resolves the tenant of a request (T-012). The Account SID passed here must come from a request whose
 * Twilio signature has already been verified with that tenant's credentials (INT-03, INT-09); never
 * from a request body field or from model output. Implementations throw TenantUnresolvedError for an
 * unknown SID, which the ingress layer turns into HTTP 403.
 */
export interface TenantResolverPort {
  resolveByAccountSid(accountSid: string, correlationId: string): Promise<ResolvedTenant>;
}
