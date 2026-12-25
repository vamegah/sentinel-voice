// In-memory SecretsPort for tests and local runs (T-031). Values are scoped by tenant: a reference
// resolves only for the tenant it was registered for. Test values must be synthetic.
import { ExternalFailureError } from "../../errors/index.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TenantContext } from "../../tenancy/context.js";

export class InMemorySecrets implements SecretsPort {
  private readonly values = new Map<string, string>();
  readonly lookups: { tenantId: string; reference: string }[] = [];

  /** Registers a value for one tenant's reference. */
  set(tenantId: string, reference: string, value: string): this {
    this.values.set(`${tenantId}|${reference}`, value);
    return this;
  }

  resolve(context: TenantContext, reference: string): Promise<string> {
    this.lookups.push({ tenantId: context.tenantId, reference });
    const value = this.values.get(`${context.tenantId}|${reference}`);
    return value === undefined ? Promise.reject(new ExternalFailureError("secrets")) : Promise.resolve(value);
  }
}
