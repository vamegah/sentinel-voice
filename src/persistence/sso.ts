// Sign-in state for dashboard SSO (T-051; migration 0008; decision 0013). Every key is stored as its SHA-256,
// under the tenant's context and row-level security. Each entry is single use: consume deletes it and returns
// its value in one statement, so two copies of the same callback cannot both succeed.
import { createHash } from "node:crypto";
import type { ClockPort } from "../ports/clock.js";
import { parseTenantConfig, type Region, type TenantConfig } from "../tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../tenancy/context.js";
import type { TenantDatabase } from "./db.js";

export type SsoStateKind = "oidc" | "saml_request" | "saml_assertion";
/** How long a sign-in may take from the redirect to the callback. */
export const SSO_STATE_TTL_MS = 10 * 60_000;

function keyHash(key: string): string {
  return createHash("sha256").update(`sso-state:${key}`).digest("hex");
}

export class PostgresSsoStates {
  constructor(
    private readonly database: TenantDatabase,
    private readonly clock: ClockPort,
  ) {}

  /** The tenant with this public token, or undefined. Its config is parsed; an invalid config is undefined. */
  async resolveTenantByRef(tenantRef: string, correlationId: string): Promise<{ context: TenantContext; config: TenantConfig } | undefined> {
    const rows = await this.database.withoutTenant(async (client) => {
      const result = await client.query<{ tenant_id: string; tenant_ref: string; region: Region; config: unknown }>("SELECT * FROM resolve_tenant_by_ref($1)", [tenantRef]);
      return result.rows;
    });
    const row = rows[0];
    if (row === undefined) return undefined;
    try {
      return { context: issueTenantContext({ tenantId: row.tenant_id, tenantRef: row.tenant_ref, region: row.region, correlationId }), config: parseTenantConfig(row.config) };
    } catch {
      return undefined;
    }
  }

  /** Stores a value under a key. Returns false if the key is already stored (and not expired). */
  async save(context: TenantContext, kind: SsoStateKind, key: string, value: string, expiresAt?: Date): Promise<boolean> {
    const now = this.clock.now();
    return await this.database.withTenant(context, async (client) => {
      await client.query("DELETE FROM sso_states WHERE tenant_id = $1 AND expires_at <= $2", [context.tenantId, now]);
      const result = await client.query(
        "INSERT INTO sso_states (tenant_id, kind, key_hash, value, expires_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        [context.tenantId, kind, keyHash(key), value, expiresAt ?? new Date(now.getTime() + SSO_STATE_TTL_MS)],
      );
      return result.rowCount === 1;
    });
  }

  async get(context: TenantContext, kind: SsoStateKind, key: string): Promise<string | undefined> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ value: string }>(
        "SELECT value FROM sso_states WHERE tenant_id = $1 AND kind = $2 AND key_hash = $3 AND expires_at > $4",
        [context.tenantId, kind, keyHash(key), this.clock.now()],
      );
      return result.rows[0]?.value;
    });
  }

  /** Deletes the entry and returns its value if it existed and had not expired. */
  async consume(context: TenantContext, kind: SsoStateKind, key: string): Promise<string | undefined> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ value: string; expires_at: Date }>(
        "DELETE FROM sso_states WHERE tenant_id = $1 AND kind = $2 AND key_hash = $3 RETURNING value, expires_at",
        [context.tenantId, kind, keyHash(key)],
      );
      const row = result.rows[0];
      return row !== undefined && row.expires_at.getTime() > this.clock.now().getTime() ? row.value : undefined;
    });
  }

  /**
   * node-saml's cache interface (CacheProvider in @node-saml/node-saml 5.2.0), backed by this table for one
   * tenant, so request IDs and assertion IDs are shared by every instance.
   */
  samlCache(context: TenantContext) {
    return {
      saveAsync: async (key: string, value: string) => {
        const saved = await this.save(context, "saml_request", key, value);
        return saved ? { value, createdAt: this.clock.now().getTime() } : null;
      },
      getAsync: async (key: string) => (await this.get(context, "saml_request", key)) ?? null,
      removeAsync: async (key: string | null) => (key === null ? null : ((await this.consume(context, "saml_request", key)) ?? null)),
      consumeAsync: async (key: string) => (await this.consume(context, "saml_request", key)) ?? null,
      saveIfAbsentAsync: async (key: string, value: string, expiresAtMs: number) => await this.save(context, "saml_assertion", key, value, new Date(expiresAtMs)),
    };
  }
}
