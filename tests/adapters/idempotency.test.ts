// T-021: idempotency store (in-memory) and deterministic key derivation.
import { describe, expect, it } from "vitest";
import { InMemoryIdempotency } from "../../src/adapters/fakes/idempotency.js";
import { inboundEventKey, ticketIdempotencyKey } from "../../src/domain/idempotency-keys.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { idempotencyContract } from "../shared/idempotency-contract.js";

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const tenantA = issueTenantContext({ tenantId: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10", tenantRef: "tok_TENANTA000000000001", region: "US", correlationId });
const tenantB = issueTenantContext({ tenantId: "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21", tenantRef: "tok_TENANTB000000000002", region: "EU", correlationId });

describe("InMemoryIdempotency", () => {
  idempotencyContract(() => new InMemoryIdempotency(), tenantA, tenantB, "mem");
});

describe("idempotency keys", () => {
  it("are deterministic 64-character hex values", () => {
    const key = ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-A", 1);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-A", 1)).toBe(key);
  });

  it("change with tenant, call and report version", () => {
    const base = ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-A", 1);
    expect(ticketIdempotencyKey(tenantB.tenantId, "CALLDEMO-A", 1)).not.toBe(base);
    expect(ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-B", 1)).not.toBe(base);
    expect(ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-A", 2)).not.toBe(base);
  });

  it("cannot collide by moving characters between parts", () => {
    expect(inboundEventKey("ab", "c")).not.toBe(inboundEventKey("a", "bc"));
  });

  it("reject invalid report versions", () => {
    expect(() => ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-A", 0)).toThrow(RangeError);
    expect(() => ticketIdempotencyKey(tenantA.tenantId, "CALLDEMO-A", 1.5)).toThrow(RangeError);
  });

  it("do not contain the call SID", () => {
    expect(inboundEventKey("CALLDEMO-A", "evt-001")).not.toContain("CALLDEMO");
  });
});
