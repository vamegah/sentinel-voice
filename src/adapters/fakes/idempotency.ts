// In-memory idempotency store (T-021) with the same semantics as the PostgreSQL store: one execution per
// (tenant, scope, key), concurrent callers wait for the first, failures are not recorded.
import { assertIdempotencyInput, type IdempotencyPort, type IdempotencyScope, type IdempotentResult } from "../../ports/idempotency.js";
import type { TenantContext } from "../../tenancy/context.js";

export class InMemoryIdempotency implements IdempotencyPort {
  private readonly results = new Map<string, string>();
  private readonly locks = new Map<string, Promise<void>>();

  async run<T>(context: TenantContext, scope: IdempotencyScope, key: string, work: () => Promise<T>): Promise<IdempotentResult<T>> {
    assertIdempotencyInput(scope, key);
    const id = `${context.tenantId}|${scope}|${key}`;
    // Serialize callers of the same id: each waits for the previous holder.
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.locks.set(id, chained);
    await previous;
    try {
      const stored = this.results.get(id);
      if (stored !== undefined) return { result: JSON.parse(stored) as T, replayed: true };
      const result = await work();
      this.results.set(id, JSON.stringify(result ?? null));
      return { result, replayed: false };
    } finally {
      release();
      if (this.locks.get(id) === chained) this.locks.delete(id);
    }
  }
}
