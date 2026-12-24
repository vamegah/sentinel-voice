// Shared behavior tests for every IdempotencyPort implementation (T-021). Used by the offline in-memory
// test and the PostgreSQL integration test, so both stores are held to the same contract.
import * as fc from "fast-check";
import { expect, it } from "vitest";
import type { IdempotencyPort } from "../../src/ports/idempotency.js";
import type { TenantContext } from "../../src/tenancy/context.js";

export function idempotencyContract(make: () => IdempotencyPort, tenantA: TenantContext, tenantB: TenantContext, prefix: string): void {
  it("returns the original result for a duplicate key and does not run the work again", async () => {
    const store = make();
    let runs = 0;
    const work = () => {
      runs += 1;
      return Promise.resolve({ reference: `DEMO-${String(runs)}` });
    };
    const first = await store.run(tenantA, "ticket_create", `${prefix}-dup`, work);
    const second = await store.run(tenantA, "ticket_create", `${prefix}-dup`, work);
    expect(first).toEqual({ result: { reference: "DEMO-1" }, replayed: false });
    expect(second).toEqual({ result: { reference: "DEMO-1" }, replayed: true });
    expect(runs).toBe(1);
  });

  it("runs concurrent calls with the same key once", async () => {
    const store = make();
    let runs = 0;
    const work = async () => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { n: runs };
    };
    const results = await Promise.all(Array.from({ length: 5 }, () => store.run(tenantA, "ticket_create", `${prefix}-concurrent`, work)));
    expect(runs).toBe(1);
    expect(new Set(results.map((item) => JSON.stringify(item.result))).size).toBe(1);
    expect(results.filter((item) => !item.replayed)).toHaveLength(1);
  });

  it("records nothing when the work fails, so a retry runs it", async () => {
    const store = make();
    await expect(store.run(tenantA, "ticket_create", `${prefix}-fail`, () => Promise.reject(new Error("timeout")))).rejects.toThrow("timeout");
    const retry = await store.run(tenantA, "ticket_create", `${prefix}-fail`, () => Promise.resolve("ok"));
    expect(retry).toEqual({ result: "ok", replayed: false });
  });

  it("keeps keys separate per tenant and per scope", async () => {
    const store = make();
    const a = await store.run(tenantA, "ticket_create", `${prefix}-shared`, () => Promise.resolve("a"));
    const b = await store.run(tenantB, "ticket_create", `${prefix}-shared`, () => Promise.resolve("b"));
    const c = await store.run(tenantA, "inbound_event", `${prefix}-shared`, () => Promise.resolve("c"));
    expect([a.result, b.result, c.result]).toEqual(["a", "b", "c"]);
    expect([a.replayed, b.replayed, c.replayed]).toEqual([false, false, false]);
  });

  it("rejects unknown scopes and malformed keys", async () => {
    const store = make();
    await expect(store.run(tenantA, "unknown" as "ticket_create", "k", () => Promise.resolve(1))).rejects.toThrow(RangeError);
    await expect(store.run(tenantA, "ticket_create", "has spaces", () => Promise.resolve(1))).rejects.toThrow(RangeError);
    await expect(store.run(tenantA, "ticket_create", "x".repeat(129), () => Promise.resolve(1))).rejects.toThrow(RangeError);
  });

  it("any sequence of repeated calls executes each key once (property test, Correctness Property 5)", async () => {
    const store = make();
    let round = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom("k1", "k2", "k3"), { minLength: 1, maxLength: 12 }), async (keys) => {
        round += 1;
        const executed = new Map<string, number>();
        for (const key of keys) {
          const id = `${prefix}-prop-${String(round)}-${key}`;
          await store.run(tenantA, "inbound_event", id, () => {
            executed.set(key, (executed.get(key) ?? 0) + 1);
            return Promise.resolve(key);
          });
        }
        return [...executed.values()].every((count) => count === 1) && executed.size === new Set(keys).size;
      }),
      { numRuns: 25 },
    );
  });
}
