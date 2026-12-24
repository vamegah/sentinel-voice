// T-019: deterministic fakes with fault injection. These fakes back the scripted end-to-end call tests
// (T-023), so their own behavior is tested here. All data is synthetic.
import { describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { FaultPlan } from "../../src/adapters/fakes/faults.js";
import { FakeAudit, FakeIdentity, FakeNotifier, FakeTelephony, FakeTicketing, ScriptedLlm } from "../../src/adapters/fakes/services.js";
import { ExternalFailureError, ExternalTimeoutError } from "../../src/errors/index.js";
import { issueTenantContext } from "../../src/tenancy/context.js";

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const tenantA = issueTenantContext({ tenantId: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10", tenantRef: "tok_TENANTA000000000001", region: "US", correlationId });
const tenantB = issueTenantContext({ tenantId: "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21", tenantRef: "tok_TENANTB000000000002", region: "EU", correlationId });
const callId = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";

describe("FaultPlan", () => {
  it("throws planned faults in order, then behaves", () => {
    const plan = new FaultPlan().plan("op", "timeout", "error");
    expect(() => plan.apply("op", "dep")).toThrow(ExternalTimeoutError);
    expect(() => plan.apply("op", "dep")).toThrow(ExternalFailureError);
    expect(() => plan.apply("op", "dep")).not.toThrow();
    expect(plan.pending("op")).toBe(0);
  });
});

describe("FakeIdentity", () => {
  const identity = new FakeIdentity({
    [tenantA.tenantId]: [{ employeeId: "0427", employeeToken: "tok_EMPA0000000000000001", displayName: "Jane Doe" }],
    [tenantB.tenantId]: [{ employeeId: "0427", employeeToken: "tok_EMPB0000000000000001", displayName: "Arjun Mehta" }],
  });

  it("matches only within the caller's tenant", async () => {
    expect(await identity.verify(tenantA, "0427")).toEqual({ matched: true, employeeToken: "tok_EMPA0000000000000001" });
    expect(await identity.verify(tenantB, "0427")).toEqual({ matched: true, employeeToken: "tok_EMPB0000000000000001" });
    expect(await identity.verify(tenantA, "9999")).toEqual({ matched: false });
    expect(await identity.directoryNames(tenantA)).toEqual(["Jane Doe"]);
  });

  it("injects faults", async () => {
    const faulty = new FakeIdentity({}, new FaultPlan().plan("verify", "timeout"));
    await expect(faulty.verify(tenantA, "0427")).rejects.toBeInstanceOf(ExternalTimeoutError);
    expect(await faulty.verify(tenantA, "0427")).toEqual({ matched: false });
  });
});

describe("ScriptedLlm", () => {
  it("returns canned responses in order, including malformed ones, and records requests", async () => {
    const llm = new ScriptedLlm([{ toolCalls: [{ tool: "extract_incident_fields", arguments: { location: "Bay 4" } }] }, { toolCalls: ["not an object"], text: 42 }]);
    const request = { turn: "it happened at bay 4", missingSlots: ["location"], allowedTools: ["extract_incident_fields"] };
    expect((await llm.propose(tenantA, request)).toolCalls).toHaveLength(1);
    expect((await llm.propose(tenantA, request)).text).toBe(42);
    expect(await llm.propose(tenantA, request)).toEqual({ toolCalls: [], text: "" });
    expect(llm.requests).toHaveLength(3);
  });

  it("injects timeouts", async () => {
    const llm = new ScriptedLlm([], new FaultPlan().plan("propose", "timeout"));
    await expect(llm.propose(tenantA, { turn: "", missingSlots: [], allowedTools: [] })).rejects.toBeInstanceOf(ExternalTimeoutError);
  });
});

describe("FakeTicketing", () => {
  it("creates one ticket per idempotency key and tenant, counting every attempt", async () => {
    const ticketing = new FakeTicketing(new FaultPlan().plan("create", "error"));
    await expect(ticketing.create(tenantA, { a: 1 }, "key-1")).rejects.toBeInstanceOf(ExternalFailureError);
    const first = await ticketing.create(tenantA, { a: 1 }, "key-1");
    const retry = await ticketing.create(tenantA, { a: 1 }, "key-1");
    const otherTenant = await ticketing.create(tenantB, { a: 1 }, "key-1");
    expect(first.reference).toBe(retry.reference);
    expect(otherTenant.reference).not.toBe(first.reference);
    expect(ticketing.created).toHaveLength(2);
    expect(ticketing.attempts).toBe(4);
  });
});

describe("FakeAudit", () => {
  const event = (eventType: string, eventKey = "1") => ({ callId, eventType, eventKey, actor: "system", payload: { method: "dtmf" } });

  it("chains records per tenant and verifies them", async () => {
    const audit = new FakeAudit();
    const first = await audit.append(tenantA, event("call_start"));
    const second = await audit.append(tenantA, event("consent"));
    await audit.append(tenantB, event("call_start"));
    expect([first.seq, second.seq]).toEqual([1, 2]);
    expect(await audit.verify(tenantA)).toEqual({ valid: true, records: 2 });
    expect(await audit.verify(tenantB)).toEqual({ valid: true, records: 1 });
    expect(audit.eventTypes(tenantA.tenantId)).toEqual(["call_start", "consent"]);
  });

  it("deduplicates the same (call, event type, event key)", async () => {
    const audit = new FakeAudit();
    const a = await audit.append(tenantA, event("auth_fail", "attempt-1"));
    const b = await audit.append(tenantA, event("auth_fail", "attempt-1"));
    await audit.append(tenantA, event("auth_fail", "attempt-2"));
    expect(b).toEqual(a);
    expect(audit.eventTypes(tenantA.tenantId)).toEqual(["auth_fail", "auth_fail"]);
  });

  it("detects tampering", async () => {
    const audit = new FakeAudit();
    await audit.append(tenantA, event("call_start"));
    await audit.append(tenantA, event("consent"));
    audit.tamper(tenantA.tenantId, 1, { method: "voice" });
    expect(await audit.verify(tenantA)).toEqual({ valid: false, brokenAtSeq: 1 });
  });

  it("injects write failures", async () => {
    const audit = new FakeAudit(new FaultPlan().plan("append", "error"));
    await expect(audit.append(tenantA, event("call_start"))).rejects.toBeInstanceOf(ExternalFailureError);
    expect(await audit.verify(tenantA)).toEqual({ valid: true, records: 0 });
  });
});

describe("FakeNotifier and FakeTelephony", () => {
  it("record what they were asked to do", async () => {
    const notifier = new FakeNotifier();
    await notifier.notifyResponder(tenantA, { reportId: callId, correlationId, severityLevel: "S1", reasonCode: "critical_incident" });
    expect(notifier.notices).toHaveLength(1);
    const telephony = new FakeTelephony(new FaultPlan().plan("send", "error"));
    await expect(telephony.send("tok_CALL0000000000000001", { kind: "say", text: "hello" })).rejects.toBeInstanceOf(ExternalFailureError);
    await telephony.send("tok_CALL0000000000000001", { kind: "end" });
    expect(telephony.sent).toEqual([{ callRef: "tok_CALL0000000000000001", action: { kind: "end" } }]);
  });
});

describe("CallScript", () => {
  const script = new CallScript().connected().speech("yes").dtmf("0427").silence().ended();

  it("assigns stable, unique event IDs", () => {
    const ids = script.build().map((event) => event.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe("tok_CALL0000000000000001-evt-001");
  });

  it("injects duplicates, swaps and drops", () => {
    const kinds = (events: readonly { kind: string }[]) => events.map((event) => event.kind);
    expect(kinds(script.withDuplicate(2))).toEqual(["connected", "speech", "dtmf", "dtmf", "silence", "ended"]);
    expect(script.withDuplicate(2)[2]?.eventId).toBe(script.withDuplicate(2)[3]?.eventId);
    expect(kinds(script.withSwap(1))).toEqual(["connected", "dtmf", "speech", "silence", "ended"]);
    expect(kinds(script.withDrop(3))).toEqual(["connected", "speech", "dtmf", "ended"]);
  });
});
