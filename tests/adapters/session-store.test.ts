// T-019a: shared session store. State survives a handler restart, a reconnect on another instance
// restores state, writes are compare-and-set, duplicates are detected, keys are tenant-scoped, and
// entries expire. Call SIDs here are synthetic placeholders, not Twilio identifiers.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { InMemorySessionStore, SessionBacking } from "../../src/adapters/session/in-memory.js";
import { initialCallState, transition } from "../../src/orchestrator/fsm.js";
import type { CallSession } from "../../src/ports/session-store.js";
import { issueTenantContext } from "../../src/tenancy/context.js";

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const tenantA = issueTenantContext({ tenantId: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10", tenantRef: "tok_TENANTA000000000001", region: "US", correlationId });
const tenantB = issueTenantContext({ tenantId: "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21", tenantRef: "tok_TENANTB000000000002", region: "EU", correlationId });
const callSid = "CALLDEMO0001";
const limits = { maxAuthAttempts: 3, maxConsentTimeouts: 2, maxSilenceTimeouts: 3, maxLowConfidenceTurns: 2 };

function session(overrides: Partial<CallSession> = {}): CallSession {
  return {
    callRef: "tok_CALL0000000000000001",
    correlationId,
    reportId: "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b",
    fsm: initialCallState,
    slots: {},
    transcriptSeq: 0,
    startedAt: "2027-01-02T10:00:00.000Z",
    ...overrides,
  };
}

describe("InMemorySessionStore", () => {
  it("keeps state across a handler restart and restores it on a reconnect to another instance", async () => {
    const backing = new SessionBacking();
    const clock = new FakeClock();
    const instanceOne = new InMemorySessionStore(backing, clock);
    let fsm = transition(initialCallState, { type: "call_connected", admitted: true }, limits).state;
    fsm = transition(fsm, { type: "consent_ack" }, limits).state;
    expect((await instanceOne.putCall(tenantA, callSid, session({ fsm, slots: { location: "Bay 4" } }), 0, 600)).ok).toBe(true);

    // A new instance (restart, or a WebSocket reconnect routed elsewhere) sees the same state.
    const instanceTwo = new InMemorySessionStore(backing, clock);
    const restored = await instanceTwo.getCall(tenantA, callSid);
    expect(restored?.session.fsm.name).toBe("Authenticating");
    expect(restored?.session.slots).toEqual({ location: "Bay 4" });
    expect(restored?.version).toBe(1);
    const next = transition(restored?.session.fsm ?? initialCallState, { type: "ws_dropped", reconnectValid: true }, limits);
    expect(next.state.name).toBe("Authenticating");
  });

  it("stores copies, not shared references", async () => {
    const store = new InMemorySessionStore(new SessionBacking(), new FakeClock());
    const original = { ...session(), slots: { location: "Bay 4" } };
    await store.putCall(tenantA, callSid, original, 0, 600);
    (original.slots as { location: string }).location = "changed";
    expect((await store.getCall(tenantA, callSid))?.session.slots).toEqual({ location: "Bay 4" });
  });

  it("rejects a stale write from a second instance (compare-and-set)", async () => {
    const backing = new SessionBacking();
    const clock = new FakeClock();
    const a = new InMemorySessionStore(backing, clock);
    const b = new InMemorySessionStore(backing, clock);
    await a.putCall(tenantA, callSid, session(), 0, 600);
    const readByA = await a.getCall(tenantA, callSid);
    const readByB = await b.getCall(tenantA, callSid);
    expect(await a.putCall(tenantA, callSid, session({ slots: { location: "A" } }), readByA?.version ?? -1, 600)).toEqual({ ok: true, version: 2 });
    expect(await b.putCall(tenantA, callSid, session({ slots: { location: "B" } }), readByB?.version ?? -1, 600)).toEqual({ ok: false, reason: "version_conflict" });
    expect((await b.getCall(tenantA, callSid))?.session.slots).toEqual({ location: "A" });
    expect(await a.putCall(tenantA, callSid, session(), 0, 600)).toEqual({ ok: false, reason: "version_conflict" });
  });

  it("detects duplicate event deliveries across instances", async () => {
    const backing = new SessionBacking();
    const clock = new FakeClock();
    const a = new InMemorySessionStore(backing, clock);
    const b = new InMemorySessionStore(backing, clock);
    expect(await a.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(true);
    expect(await b.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(false);
    expect(await b.markEventProcessed(tenantA, callSid, "evt-002", 600)).toBe(true);
  });
  it("lets a cleared event ID be processed again, for that tenant and call only", async () => {
    const backing = new SessionBacking();
    const store = new InMemorySessionStore(backing, new FakeClock());
    await store.markEventProcessed(tenantA, callSid, "evt-001", 600);
    await store.markEventProcessed(tenantA, "CALLOTHER0001", "evt-001", 600);
    await store.clearEventProcessed(tenantA, callSid, "evt-001");
    expect(await store.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(true);
    expect(await store.markEventProcessed(tenantA, "CALLOTHER0001", "evt-001", 600)).toBe(false);
    await expect(store.clearEventProcessed(tenantA, callSid, "bad id!")).rejects.toThrow(RangeError);
  });

  it("scopes every key by tenant", async () => {
    const store = new InMemorySessionStore(new SessionBacking(), new FakeClock());
    await store.putCall(tenantA, callSid, session({ slots: { location: "A only" } }), 0, 600);
    expect(await store.getCall(tenantB, callSid)).toBeUndefined();
    expect(await store.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(true);
    expect(await store.markEventProcessed(tenantB, callSid, "evt-001", 600)).toBe(true);
    expect(await store.incrementCounter(tenantA, "caller:tok_CALLER000000000001", 3600)).toBe(1);
    expect(await store.incrementCounter(tenantB, "caller:tok_CALLER000000000001", 3600)).toBe(1);
  });

  it("expires sessions and event marks after their TTL", async () => {
    const clock = new FakeClock();
    const store = new InMemorySessionStore(new SessionBacking(), clock);
    await store.putCall(tenantA, callSid, session(), 0, 360);
    await store.markEventProcessed(tenantA, callSid, "evt-001", 360);
    clock.advance(359_000);
    expect(await store.getCall(tenantA, callSid)).toBeDefined();
    clock.advance(1_000);
    expect(await store.getCall(tenantA, callSid)).toBeUndefined();
    expect(await store.markEventProcessed(tenantA, callSid, "evt-001", 360)).toBe(true);
  });

  it("counts in fixed windows", async () => {
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    const store = new InMemorySessionStore(new SessionBacking(), clock);
    const key = "caller:tok_CALLER000000000001";
    for (let expected = 1; expected <= 5; expected += 1) expect(await store.incrementCounter(tenantA, key, 3600)).toBe(expected);
    clock.advance(3_600_000);
    expect(await store.incrementCounter(tenantA, key, 3600)).toBe(1);
  });

  it("rejects malformed keys and durations", async () => {
    const store = new InMemorySessionStore(new SessionBacking(), new FakeClock());
    await expect(store.getCall(tenantA, "bad sid!")).rejects.toThrow(RangeError);
    await expect(store.markEventProcessed(tenantA, callSid, "bad id with spaces", 600)).rejects.toThrow(RangeError);
    await expect(store.incrementCounter(tenantA, "key", 0)).rejects.toThrow(RangeError);
    await expect(store.putCall(tenantA, callSid, session(), 0, 1.5)).rejects.toThrow(RangeError);
  });
});
