// Secrets port (design Components and Interfaces "SecretsPort"; T-031). Tenant configs hold "secret:"
// references only (src/tenancy/config.ts); this port turns a reference into its value at use time. The
// vault adapter is T-047 (M3); tests use InMemorySecrets in src/adapters/fakes/secrets.ts.
// Values returned here are secret: never log, persist or echo them.
import type { TenantContext } from "../tenancy/context.js";

export interface SecretsPort {
  /** Resolves a tenant's "secret:" reference. Rejects with ExternalFailureError("secrets") if it cannot be resolved. */
  resolve(context: TenantContext, reference: string): Promise<string>;
}
