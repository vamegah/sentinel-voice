// Environment-variable SecretsPort for local runs and the demo deployment (decision 0005 item 8; design
// "Vercel environment variables for the demo"). The vault adapter is T-047.
// A reference secret:<path> reads SENTINEL_SECRET_<PATH>: the path upper-cased, every character other than
// A-Z and 0-9 turned into "_". Each tenant may read only paths under its own prefix (for example "demo/"),
// so one tenant's config cannot name another tenant's secret. Values are never logged; a missing or empty
// value fails with ExternalFailureError("secrets"), which names neither the reference nor the variable.
import { ExternalFailureError } from "../../errors/index.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TenantContext } from "../../tenancy/context.js";

const referencePattern = /^secret:([A-Za-z0-9/_.-]{1,200})$/;
const prefixPattern = /^[a-z0-9][a-z0-9_-]{0,62}\/$/;

/** The environment variable that holds a secret path. */
export function envNameFor(path: string): string {
  return `SENTINEL_SECRET_${path.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

export class EnvSecrets implements SecretsPort {
  private readonly prefixes: ReadonlyMap<string, string>;

  /**
   * @param environment - the process environment (or a copy in tests).
   * @param tenantPrefixes - tenant ID to the secret path prefix it may read, for example "demo/".
   */
  constructor(
    private readonly environment: Readonly<Record<string, string | undefined>>,
    tenantPrefixes: ReadonlyMap<string, string>,
  ) {
    for (const prefix of tenantPrefixes.values()) if (!prefixPattern.test(prefix)) throw new RangeError("secret path prefixes look like name/");
    this.prefixes = tenantPrefixes;
  }

  resolve(context: TenantContext, reference: string): Promise<string> {
    const path = referencePattern.exec(reference)?.[1];
    const prefix = this.prefixes.get(context.tenantId);
    if (path === undefined || prefix === undefined || !path.startsWith(prefix) || path.includes("..")) {
      return Promise.reject(new ExternalFailureError("secrets"));
    }
    const value = this.environment[envNameFor(path)];
    return value === undefined || value.trim() === "" ? Promise.reject(new ExternalFailureError("secrets")) : Promise.resolve(value.trim());
  }
}
