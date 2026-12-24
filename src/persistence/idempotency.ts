// PostgreSQL idempotency store (T-021). Within one tenant transaction it takes a transaction-scoped
// advisory lock on (tenant, scope, key), returns a recorded result if there is one, and otherwise runs the
// work and records its result before committing. Concurrent callers with the same key block on the lock
// and then see the recorded result. If the work throws, the transaction rolls back and nothing is recorded.
// The lock is held while the work runs, so work must be short and have its own timeout.
import { assertIdempotencyInput, type IdempotencyPort, type IdempotencyScope, type IdempotentResult } from "../ports/idempotency.js";
import type { ClockPort } from "../ports/clock.js";
import type { TenantContext } from "../tenancy/context.js";
import type { TenantDatabase } from "./db.js";

export class PostgresIdempotency implements IdempotencyPort {
  constructor(
    private readonly database: TenantDatabase,
    private readonly clock: ClockPort,
  ) {}

  async run<T>(context: TenantContext, scope: IdempotencyScope, key: string, work: () => Promise<T>): Promise<IdempotentResult<T>> {
    assertIdempotencyInput(scope, key);
    return await this.database.withTenant(context, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`idempotency|${context.tenantId}|${scope}|${key}`]);
      const existing = await client.query<{ result: unknown }>("SELECT result FROM idempotency_keys WHERE tenant_id = $1 AND scope = $2 AND key = $3", [
        context.tenantId,
        scope,
        key,
      ]);
      const row = existing.rows[0];
      if (row !== undefined) return { result: row.result as T, replayed: true };
      const result = await work();
      await client.query("INSERT INTO idempotency_keys (tenant_id, scope, key, result, created_at) VALUES ($1, $2, $3, $4, $5)", [
        context.tenantId,
        scope,
        key,
        JSON.stringify(result ?? null),
        this.clock.now(),
      ]);
      return { result, replayed: false };
    });
  }
}
