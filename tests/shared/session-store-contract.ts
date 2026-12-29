// Shared contract for SessionStorePort implementations (T-019a, R-20). Run against the in-memory store
// (tests/adapters/session-store-contract.test.ts) and the PostgreSQL store
// (tests/integration/session-store-postgres.test.ts). Two store instances on one backing stand for two
// function instances sharing one database.
import { describe, expect, it } from "vitest";
import type { FakeClock } from "../../src/adapters/fakes/clock.js";
import { initialCallState, transition } from "../../src/orchestrator/fsm.js";
import type { CallSession, SessionStorePort } from "../../src/ports/session-store.js";
import type { TenantContext } from "../../src/tenancy/context.js";

export interface SessionStoreFixture {
  /** Two instances sharing one backing, and the clock both use. Each call gives a fresh, empty backing. */
  readonly create: () => Promise<{ a: SessionStorePort; b: SessionStorePort; clock: FakeClock }>;
  readonly tenantA: TenantContext;
  readonly tenantB: TenantContext;
}

const limits = { maxAuthAttempts: 3, maxConsentTimeouts: 2, maxSilenceTimeouts: 3, maxLowConfidenceTurns: 2 };

function session(correlationId: string, overrides: Partial<CallSession> = {}): CallSession {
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

export function sessionStoreContract(name: string, fixture: SessionStoreFixture): void {
  const { tenantA, tenantB } = fixture;
  const callSid = "CALLDEMO0001";
  const s = (overrides: Partial<CallSession> = {}) => session(tenantA.correlationId, overrides);

  describe(`${name}: SessionStorePort contract`, () => {
    it("restores a call written by one instance on another", async () => {
      const { a, b } = await fixture.create();
      let fsm = transition(initialCallState, { type: "call_connected", admitted: true }, limits).state;
      fsm = transition(fsm, { type: "consent_ack" }, limits).state;
      expect(await a.putCall(tenantA, callSid, s({ fsm, slots: { location: "Bay 4" }, keypadBuffer: "12" }), 0, 600)).toEqual({ ok: true, version: 1 });
      const restored = await b.getCall(tenantA, callSid);
      expect(restored?.version).toBe(1);
      expect(restored?.session).toEqual(s({ fsm, slots: { location: "Bay 4" }, keypadBuffer: "12" }));
    });

    it("rejects stale and duplicate-create writes (compare-and-set)", async () => {
      const { a, b } = await fixture.create();
      await a.putCall(tenantA, callSid, s(), 0, 600);
      expect(await a.putCall(tenantA, callSid, s({ slots: { location: "A" } }), 1, 600)).toEqual({ ok: true, version: 2 });
      expect(await b.putCall(tenantA, callSid, s({ slots: { location: "B" } }), 1, 600)).toEqual({ ok: false, reason: "version_conflict" });
      expect((await b.getCall(tenantA, callSid))?.session.slots).toEqual({ location: "A" });
      expect(await a.putCall(tenantA, callSid, s(), 0, 600)).toEqual({ ok: false, reason: "version_conflict" });
      expect(await a.putCall(tenantA, "CALLNEVER0001", s(), 3, 600)).toEqual({ ok: false, reason: "version_conflict" });
    });

    it("lets only one of two concurrent writers with the same version win", async () => {
      const { a, b } = await fixture.create();
      await a.putCall(tenantA, callSid, s(), 0, 600);
      const results = await Promise.all([a.putCall(tenantA, callSid, s({ slots: { location: "A" } }), 1, 600), b.putCall(tenantA, callSid, s({ slots: { location: "B" } }), 1, 600)]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect((await a.getCall(tenantA, callSid))?.version).toBe(2);
    });

    it("detects duplicate event deliveries across instances, and lets a cleared ID run again", async () => {
      const { a, b } = await fixture.create();
      expect(await a.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(true);
      expect(await b.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(false);
      expect(await a.markEventProcessed(tenantA, "CALLOTHER0001", "evt-001", 600)).toBe(true);
      await b.clearEventProcessed(tenantA, callSid, "evt-001");
      expect(await a.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(true);
      expect(await a.markEventProcessed(tenantA, "CALLOTHER0001", "evt-001", 600)).toBe(false);
    });

    it("scopes every entry by tenant", async () => {
      const { a } = await fixture.create();
      await a.putCall(tenantA, callSid, s({ slots: { location: "A only" } }), 0, 600);
      expect(await a.getCall(tenantB, callSid)).toBeUndefined();
      expect(await a.putCall(tenantB, callSid, s(), 1, 600)).toEqual({ ok: false, reason: "version_conflict" });
      expect(await a.markEventProcessed(tenantA, callSid, "evt-001", 600)).toBe(true);
      expect(await a.markEventProcessed(tenantB, callSid, "evt-001", 600)).toBe(true);
      expect(await a.incrementCounter(tenantA, "caller:tok_CALLER000000000001", 3600)).toBe(1);
      expect(await a.incrementCounter(tenantB, "caller:tok_CALLER000000000001", 3600)).toBe(1);
      await a.setFlag(tenantA, "idlock:abc", 900);
      expect(await a.hasFlag(tenantB, "idlock:abc")).toBe(false);
      expect(await a.acquireSlot(tenantA, "calls", "CALL1", 1, 600)).toBe(true);
      expect(await a.acquireSlot(tenantB, "calls", "CALL2", 1, 600)).toBe(true);
    });

    it("expires sessions, event marks and flags after their TTL; an expired call can be created again", async () => {
      const { a, clock } = await fixture.create();
      await a.putCall(tenantA, callSid, s(), 0, 360);
      await a.markEventProcessed(tenantA, callSid, "evt-001", 360);
      await a.setFlag(tenantA, "idlock:abc", 360);
      clock.advance(359_000);
      expect(await a.getCall(tenantA, callSid)).toBeDefined();
      expect(await a.hasFlag(tenantA, "idlock:abc")).toBe(true);
      clock.advance(1_000);
      expect(await a.getCall(tenantA, callSid)).toBeUndefined();
      expect(await a.hasFlag(tenantA, "idlock:abc")).toBe(false);
      expect(await a.markEventProcessed(tenantA, callSid, "evt-001", 360)).toBe(true);
      expect(await a.putCall(tenantA, callSid, s(), 0, 360)).toEqual({ ok: true, version: 1 });
    });

    it("counts in fixed windows across instances", async () => {
      const { a, b, clock } = await fixture.create();
      const key = "caller:tok_CALLER000000000001";
      for (let expected = 1; expected <= 4; expected += 1) expect(await (expected % 2 === 0 ? a : b).incrementCounter(tenantA, key, 3600)).toBe(expected);
      clock.advance(3_600_000);
      expect(await a.incrementCounter(tenantA, key, 3600)).toBe(1);
    });

    it("gives out at most limit slots, refreshes a holder's own slot, and frees released or expired slots", async () => {
      const { a, b, clock } = await fixture.create();
      expect(await a.acquireSlot(tenantA, "calls", "CALL1", 2, 300)).toBe(true);
      expect(await b.acquireSlot(tenantA, "calls", "CALL2", 2, 300)).toBe(true);
      expect(await a.acquireSlot(tenantA, "calls", "CALL3", 2, 300)).toBe(false);
      expect(await b.acquireSlot(tenantA, "calls", "CALL1", 2, 300)).toBe(true);
      await b.releaseSlot(tenantA, "calls", "CALL2");
      await b.releaseSlot(tenantA, "calls", "CALLNONE");
      expect(await a.acquireSlot(tenantA, "calls", "CALL3", 2, 300)).toBe(true);
      clock.advance(300_000);
      expect(await a.acquireSlot(tenantA, "calls", "CALL4", 1, 300)).toBe(true);
      expect(await a.acquireSlot(tenantA, "calls", "CALL5", 1, 300)).toBe(false);
    });

    it("never hands out more slots than the limit to concurrent takers", async () => {
      const { a, b } = await fixture.create();
      const taken = await Promise.all(Array.from({ length: 6 }, (_, index) => (index % 2 === 0 ? a : b).acquireSlot(tenantA, "calls", `CALL${String(index)}`, 3, 300)));
      expect(taken.filter(Boolean)).toHaveLength(3);
    });

    it("rejects malformed keys and durations", async () => {
      const { a } = await fixture.create();
      await expect(a.getCall(tenantA, "bad sid!")).rejects.toThrow(RangeError);
      await expect(a.markEventProcessed(tenantA, callSid, "bad id with spaces", 600)).rejects.toThrow(RangeError);
      await expect(a.clearEventProcessed(tenantA, callSid, "bad id!")).rejects.toThrow(RangeError);
      await expect(a.incrementCounter(tenantA, "key", 0)).rejects.toThrow(RangeError);
      await expect(a.putCall(tenantA, callSid, s(), 0, 1.5)).rejects.toThrow(RangeError);
      await expect(a.acquireSlot(tenantA, "calls", "CALL1", 0, 300)).rejects.toThrow(RangeError);
      await expect(a.setFlag(tenantA, "bad flag", 60)).rejects.toThrow(RangeError);
    });
  });
}
