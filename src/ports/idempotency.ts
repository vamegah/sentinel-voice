// Idempotency port (T-021; requirements 6 Idempotency, design Error Handling, Correctness Property 5).
// run() executes a side effect at most once per (tenant, scope, key) and returns the recorded result for
// every later call. Concurrent calls with the same key wait for the first one. If the work fails, nothing
// is recorded and a later call runs it again. Results must be JSON-serializable.
import type { TenantContext } from "../tenancy/context.js";

export const idempotencyScopes = ["ticket_create", "inbound_event", "audit_append", "export", "usage_trigger"] as const;
export type IdempotencyScope = (typeof idempotencyScopes)[number];

export interface IdempotentResult<T> {
  readonly result: T;
  /** True when the result came from an earlier run and the work was not executed again. */
  readonly replayed: boolean;
}

export interface IdempotencyPort {
  run<T>(context: TenantContext, scope: IdempotencyScope, key: string, work: () => Promise<T>): Promise<IdempotentResult<T>>;
}

const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

export function assertIdempotencyInput(scope: string, key: string): asserts scope is IdempotencyScope {
  if (!(idempotencyScopes as readonly string[]).includes(scope)) throw new RangeError("unknown idempotency scope");
  if (!keyPattern.test(key)) throw new RangeError("idempotency key must be 1 to 128 characters from A-Z a-z 0-9 _ . : -");
}
