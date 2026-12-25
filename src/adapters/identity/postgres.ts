// IdentityPort on the tenant's employees table (T-036 path; requirements 4.2; D-03, D-05).
// The 4-digit ID is never stored: the table holds HMAC-SHA256(tenant key, "<tenant_id>:<id>") (migration
// 0001), with the key resolved per tenant through SecretsPort (tenant config employee_id_key_ref). Only the
// employee token is returned; names are read only for the transcript redactor and never returned to callers.
import { createHmac } from "node:crypto";
import { ExternalFailureError } from "../../errors/index.js";
import type { createRepositories } from "../../persistence/repositories.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { IdentityPort, IdentityResult } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";

/** The stored hash of an employee ID for a tenant. Used by the service and by the seed script. */
export function employeeIdHash(key: string, tenantId: string, employeeId: string): string {
  return createHmac("sha256", key).update(`${tenantId}:${employeeId}`, "utf8").digest("hex");
}

export class PostgresIdentity implements IdentityPort {
  constructor(
    private readonly repositories: Pick<ReturnType<typeof createRepositories>, "employees">,
    private readonly secrets: SecretsPort,
    private readonly configFor: (context: TenantContext) => Promise<TenantConfig>,
  ) {}

  async verify(context: TenantContext, employeeId: string): Promise<IdentityResult> {
    if (!/^[0-9]{4}$/.test(employeeId)) return { matched: false };
    let key: string;
    try {
      key = await this.secrets.resolve(context, (await this.configFor(context)).employee_id_key_ref);
    } catch (error) {
      throw new ExternalFailureError("identity", { cause: error });
    }
    const token = await this.repositories.employees.tokenForIdHash(context, employeeIdHash(key, context.tenantId, employeeId));
    return token === undefined ? { matched: false } : { matched: true, employeeToken: token };
  }

  directoryNames(context: TenantContext): Promise<readonly string[]> {
    return this.repositories.employees.displayNames(context);
  }
}
