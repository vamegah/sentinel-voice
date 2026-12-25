// Tenant context (T-012; requirements 4.5 and 6 Multi-tenancy, design Data Models "Tenant and identity").
// A TenantContext is created only from a verified request by a TenantResolverPort implementation.
// It is branded so a plain object cannot pass for one, and every repository function takes it as its
// first parameter (see defineRepository), so there is no tenant-less data access.
import type { Region } from "./config.js";

declare const tenantContextBrand: unique symbol;

export interface TenantContext {
  readonly [tenantContextBrand]: true;
  /** Internal tenant UUID. Used for database scoping (RLS); not a secret, but not logged either. */
  readonly tenantId: string;
  /** Opaque token for logs and audit actors. */
  readonly tenantRef: string;
  readonly region: Region;
  /** Correlation ID of the request or call that produced this context. */
  readonly correlationId: string;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tokenPattern = /^tok_[A-Za-z0-9]{16,64}$/;

/**
 * Issues a TenantContext. Only TenantResolverPort implementations may call this, after the request
 * signature is verified and the tenant is looked up from the verified Account SID (INT-03, INT-09).
 * Never call it with a tenant ID taken from a request body or from LLM output (steering rule 00).
 */
export function issueTenantContext(values: {
  tenantId: string;
  tenantRef: string;
  region: Region;
  correlationId: string;
}): TenantContext {
  if (!uuidPattern.test(values.tenantId)) throw new RangeError("tenantId must be a lower-case UUID");
  if (!tokenPattern.test(values.tenantRef)) throw new RangeError("tenantRef must be a tok_ token");
  if (!uuidPattern.test(values.correlationId)) throw new RangeError("correlationId must be a lower-case UUID");
  return Object.freeze({ ...values }) as unknown as TenantContext;
}

/**
 * Returns the same tenant's context with another correlation ID (T-031), for example the stable ID of one
 * call. The tenant fields come from a context that was already issued, never from request data.
 */
export function withCorrelationId(context: TenantContext, correlationId: string): TenantContext {
  return issueTenantContext({ tenantId: context.tenantId, tenantRef: context.tenantRef, region: context.region, correlationId });
}

/** Narrowing helper for repositories: every method's first parameter must be a TenantContext. */
export type TenantScopedMethods<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => unknown
    ? A extends [infer First, ...unknown[]]
      ? [First] extends [TenantContext]
        ? T[K]
        : never
      : never
    : never;
};

/**
 * Declares a repository. Compilation fails if any method does not take a TenantContext first,
 * which is how "no repository function compiles without a context" is enforced (T-012 acceptance).
 */
export function defineRepository<T extends TenantScopedMethods<T>>(implementation: T): T {
  return implementation;
}
