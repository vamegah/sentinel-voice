// T-037: abuse controls. Unit tests on AdmissionControl with the shared in-memory session store, and
// loopback tests on the TAC ingress: a call over a limit gets <Reject reason="busy"/> before any TwiML or
// session, an unsigned request never counts, and a signed callback gives the concurrency slot back.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdmissionControl, REJECTION_AUDITS_PER_TENANT_HOUR, REJECT_TWIML, SLOT_MARGIN_SECONDS, callerHash, type AdmissionLimits } from "../../src/abuse/admission.js";
import type { TenantContext } from "../../src/tenancy/context.js";
import { FakeAudit } from "../../src/adapters/fakes/services.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { InMemorySessionStore, SessionBacking } from "../../src/adapters/session/in-memory.js";
import { RELAY_CALLBACK_PATH } from "../../src/ingress/relay-callback.js";
import { createTacIngress, type TacIngress } from "../../src/ingress/tac-ingress.js";
import { createLogger } from "../../src/observability/log.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { callbackParams, createIngressHarness, demoSidA, publicBaseUrl, signForm, tokenA } from "../ingress/ingress-harness.js";
import { configA, configB, contextA, contextB } from "../orchestrator/harness.js";

const caller = "+15005550199";
const sid = (n: number) => `CA${String(n).padStart(32, "0")}`;

function setup(limits: AdmissionLimits = { callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300 }) {
  const clock = new FakeClock("2027-01-02T10:00:00.000Z");
  const sessions = new InMemorySessionStore(new SessionBacking(), clock);
  const audit = new FakeAudit();
  const lines: string[] = [];
  const admission = new AdmissionControl({ sessions, audit, clock, logger: createLogger({ level: "trace", clock, sink: (line) => lines.push(line) }), limits });
  return { clock, sessions, audit, admission, lines };
}

describe("AdmissionControl", () => {
  it("admits up to the hourly limit per caller, rejects the next one, and opens again in the next hour", async () => {
    const t = setup({ callerCallsPerHour: 5, maxConcurrentCalls: 100, maxCallSeconds: 300 });
    for (let n = 1; n <= 5; n += 1) expect(await t.admission.admit(contextA, configA, { callSid: sid(n), from: caller })).toEqual({ admitted: true });
    expect(await t.admission.admit(contextA, configA, { callSid: sid(6), from: caller })).toEqual({ admitted: false, reason: "caller_rate_limited" });
    // Another caller and another tenant are counted separately.
    expect((await t.admission.admit(contextA, configA, { callSid: sid(7), from: "+15005550198" })).admitted).toBe(true);
    expect((await t.admission.admit(contextB, configB, { callSid: sid(8), from: caller })).admitted).toBe(true);
    t.clock.advance(3600 * 1000);
    expect((await t.admission.admit(contextA, configA, { callSid: sid(9), from: caller })).admitted).toBe(true);
  });

  it("caps concurrent calls per tenant and frees a slot when a call ends", async () => {
    const t = setup();
    for (let n = 1; n <= 3; n += 1) expect((await t.admission.admit(contextA, configA, { callSid: sid(n), from: `+1500555010${String(n)}` })).admitted).toBe(true);
    expect(await t.admission.admit(contextA, configA, { callSid: sid(4), from: "+15005550104" })).toEqual({ admitted: false, reason: "tenant_at_capacity" });
    expect((await t.admission.admit(contextB, configB, { callSid: sid(5), from: "+15005550105" })).admitted).toBe(true);
    await t.admission.release(contextA, sid(1));
    expect((await t.admission.admit(contextA, configA, { callSid: sid(6), from: "+15005550106" })).admitted).toBe(true);
  });

  it("frees a slot whose end was never reported once the call cap and margin have passed", async () => {
    const t = setup({ callerCallsPerHour: 50, maxConcurrentCalls: 1, maxCallSeconds: 300 });
    expect((await t.admission.admit(contextA, configA, { callSid: sid(1), from: "+15005550101" })).admitted).toBe(true);
    expect((await t.admission.admit(contextA, configA, { callSid: sid(2), from: "+15005550102" })).admitted).toBe(false);
    t.clock.advance((300 + SLOT_MARGIN_SECONDS) * 1000);
    expect((await t.admission.admit(contextA, configA, { callSid: sid(3), from: "+15005550103" })).admitted).toBe(true);
  });

  it("treats a retried TwiML request for the same call as the same slot holder", async () => {
    const t = setup({ callerCallsPerHour: 50, maxConcurrentCalls: 1, maxCallSeconds: 300 });
    expect((await t.admission.admit(contextA, configA, { callSid: sid(1), from: caller })).admitted).toBe(true);
    expect((await t.admission.admit(contextA, configA, { callSid: sid(1), from: caller })).admitted).toBe(true);
  });

  it("rejects a blocklisted caller without counting it, and audits every rejection without personal data", async () => {
    const t = setup();
    const blocked = parseTenantConfig(demoTenantConfig({ blocked_caller_hashes: [callerHash(configA.tenant_id, caller)] }));
    expect(await t.admission.admit(contextA, blocked, { callSid: sid(1), from: caller })).toEqual({ admitted: false, reason: "caller_blocked" });
    expect(await t.admission.admit(contextA, blocked, { callSid: sid(1), from: caller })).toEqual({ admitted: false, reason: "caller_blocked" });
    expect(t.audit.eventTypes(contextA.tenantId)).toEqual(["call_rejected"]);
    const records = JSON.stringify(t.audit.snapshot(contextA.tenantId));
    expect(records).not.toContain("5005550199");
    expect(records).not.toContain(sid(1));
    expect(t.lines.join("\n")).not.toContain("5005550199");
    // The hash is per tenant: the same number is a different entry for another tenant.
    expect(callerHash(configB.tenant_id, caller)).not.toBe(callerHash(configA.tenant_id, caller));
  });

  it("caps answered calls per tenant per hour, gives the slot back, and opens again in the next hour (F-04)", async () => {
    const t = setup({ callerCallsPerHour: 60, maxConcurrentCalls: 4, maxCallSeconds: 300, tenantCallsPerHour: 3 });
    for (let n = 1; n <= 3; n += 1) expect((await t.admission.admit(contextA, configA, { callSid: sid(n), from: `+1500555011${String(n)}` })).admitted).toBe(true);
    expect(await t.admission.admit(contextA, configA, { callSid: sid(4), from: "+15005550114" })).toEqual({ admitted: false, reason: "tenant_rate_limited" });
    // The rejected call's slot was given back: the fourth slot is still free.
    expect(await t.sessions.acquireSlot(contextA, "concurrent_calls", "probe", 4, 60)).toBe(true);
    await t.sessions.releaseSlot(contextA, "concurrent_calls", "probe");
    expect(t.audit.eventTypes(contextA.tenantId)).toEqual(["call_rejected"]);
    // Another tenant has its own count.
    expect((await t.admission.admit(contextB, configB, { callSid: sid(5), from: "+15005550115" })).admitted).toBe(true);
    t.clock.advance(3600 * 1000);
    expect((await t.admission.admit(contextA, configA, { callSid: sid(6), from: "+15005550116" })).admitted).toBe(true);
  });

  it("does not count calls refused at capacity toward the tenant hourly cap (F-04)", async () => {
    const t = setup({ callerCallsPerHour: 60, maxConcurrentCalls: 1, maxCallSeconds: 300, tenantCallsPerHour: 2 });
    expect((await t.admission.admit(contextA, configA, { callSid: sid(1), from: "+15005550121" })).admitted).toBe(true);
    for (let n = 2; n <= 5; n += 1) expect(await t.admission.admit(contextA, configA, { callSid: sid(n), from: `+1500555012${String(n)}` })).toEqual({ admitted: false, reason: "tenant_at_capacity" });
    await t.admission.release(contextA, sid(1));
    expect((await t.admission.admit(contextA, configA, { callSid: sid(6), from: "+15005550126" })).admitted).toBe(true);
    await t.admission.release(contextA, sid(6));
    expect(await t.admission.admit(contextA, configA, { callSid: sid(7), from: "+15005550127" })).toEqual({ admitted: false, reason: "tenant_rate_limited" });
  });

  it("applies the default tenant cap of 60 answered calls per hour (F-04)", async () => {
    const t = setup({ callerCallsPerHour: 60, maxConcurrentCalls: 100, maxCallSeconds: 300 });
    for (let n = 1; n <= 60; n += 1) {
      expect((await t.admission.admit(contextA, configA, { callSid: sid(n), from: `+1500555${String(1000 + n)}` })).admitted).toBe(true);
      await t.admission.release(contextA, sid(n));
    }
    expect(await t.admission.admit(contextA, configA, { callSid: sid(61), from: "+15005552000" })).toEqual({ admitted: false, reason: "tenant_rate_limited" });
  });

  it("audits a caller's rejections once per reason per clock hour, whatever the call SID (F-05)", async () => {
    const t = setup({ callerCallsPerHour: 60, maxConcurrentCalls: 1, maxCallSeconds: 300 });
    expect((await t.admission.admit(contextA, configA, { callSid: sid(1), from: "+15005550130" })).admitted).toBe(true);
    for (let n = 2; n <= 6; n += 1) expect(await t.admission.admit(contextA, configA, { callSid: sid(n), from: caller })).toEqual({ admitted: false, reason: "tenant_at_capacity" });
    expect(t.audit.eventTypes(contextA.tenantId)).toEqual(["call_rejected"]);
    // The same caller for another reason is a second record; a repeat of it is not.
    const blocked = parseTenantConfig(demoTenantConfig({ blocked_caller_hashes: [callerHash(configA.tenant_id, caller)] }));
    for (let n = 7; n <= 8; n += 1) expect(await t.admission.admit(contextA, blocked, { callSid: sid(n), from: caller })).toEqual({ admitted: false, reason: "caller_blocked" });
    expect(t.audit.snapshot(contextA.tenantId).map((record) => record.event.payload)).toEqual([{ reason_code: "tenant_at_capacity" }, { reason_code: "caller_blocked" }]);
    // Another tenant has its own records.
    expect((await t.admission.admit(contextB, configB, { callSid: sid(9), from: "+15005550130" })).admitted).toBe(true);
    await t.admission.admit(contextB, configB, { callSid: sid(10), from: caller });
    expect(t.audit.eventTypes(contextB.tenantId)).toEqual(["call_rejected"]);
    // The next clock hour starts a new record.
    t.clock.advance(3600 * 1000);
    expect((await t.admission.admit(contextA, configA, { callSid: sid(11), from: "+15005550132" })).admitted).toBe(true);
    expect(await t.admission.admit(contextA, configA, { callSid: sid(12), from: "+15005550131" })).toEqual({ admitted: false, reason: "tenant_at_capacity" });
    expect(t.audit.eventTypes(contextA.tenantId)).toHaveLength(3);
    // Every rejection is still logged: 5 + 2 in tenant A, 1 in tenant B, 1 in the next hour.
    expect(t.lines.filter((line) => line.includes("abuse.call_rejected"))).toHaveLength(9);
  });

  it("writes at most 120 rejection records per tenant per hour and marks the last one (F-05)", async () => {
    const t = setup({ callerCallsPerHour: 5, maxConcurrentCalls: 1, maxCallSeconds: 300 });
    expect((await t.admission.admit(contextA, configA, { callSid: sid(1), from: "+15005559999" })).admitted).toBe(true);
    // 121 different (spoofed) numbers, each refused at capacity.
    for (let n = 0; n <= REJECTION_AUDITS_PER_TENANT_HOUR; n += 1) {
      expect((await t.admission.admit(contextA, configA, { callSid: sid(100 + n), from: `+1500555${String(2000 + n)}` })).admitted).toBe(false);
    }
    const records = t.audit.snapshot(contextA.tenantId);
    expect(records).toHaveLength(REJECTION_AUDITS_PER_TENANT_HOUR);
    expect(records.at(-1)?.event.payload).toEqual({ reason_code: "tenant_at_capacity", audit_cap_reached: true });
    expect(records.filter((record) => "audit_cap_reached" in record.event.payload)).toHaveLength(1);
    expect(t.lines.some((line) => line.includes("abuse.rejection_audit_suppressed"))).toBe(true);
    expect(t.audit.eventTypes(contextB.tenantId)).toEqual([]);
    expect(await t.audit.verify(contextA)).toEqual({ valid: true, records: REJECTION_AUDITS_PER_TENANT_HOUR });
  });

  it("still audits a rejection when the rejection counters fail (F-05)", async () => {
    const t = setup();
    const failing = new Proxy(t.sessions, {
      get(target, property, receiver) {
        if (property === "incrementCounter") {
          return (context: TenantContext, key: string, windowSeconds: number) => (key.startsWith("rej") ? Promise.reject(new Error("store down")) : target.incrementCounter(context, key, windowSeconds));
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const blocked = parseTenantConfig(demoTenantConfig({ blocked_caller_hashes: [callerHash(configA.tenant_id, caller)] }));
    const admission = new AdmissionControl({ sessions: failing, audit: t.audit, clock: t.clock, logger: createLogger({ level: "error", clock: t.clock, sink: () => undefined }), limits: { callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300 } });
    expect(await admission.admit(contextA, blocked, { callSid: sid(1), from: caller })).toEqual({ admitted: false, reason: "caller_blocked" });
    expect(t.audit.eventTypes(contextA.tenantId)).toEqual(["call_rejected"]);
  });

  it("refuses limits that are not positive whole numbers", () => {
    expect(() => setup({ callerCallsPerHour: 0, maxConcurrentCalls: 3, maxCallSeconds: 300 })).toThrow(RangeError);
    expect(() => setup({ callerCallsPerHour: 5, maxConcurrentCalls: 1.5, maxCallSeconds: 300 })).toThrow(RangeError);
    expect(() => setup({ callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300, tenantCallsPerHour: 0 })).toThrow(RangeError);
  });

  it("rejects bad blocklist entries when the tenant config is loaded", () => {
    expect(() => parseTenantConfig(demoTenantConfig({ blocked_caller_hashes: ["+15005550199"] }))).toThrow();
  });
});

describe("admission on the TAC ingress (loopback)", () => {
  const ingress = createIngressHarness();
  let server: TacIngress;
  let port = 0;
  const twimlUrl = `https://${publicBaseUrl.host}/twiml`;
  const previousAnalytics = process.env["TAC_ANALYTICS_DISABLED"];

  beforeAll(async () => {
    process.env["TAC_ANALYTICS_DISABLED"] = "true";
    server = createTacIngress({ ...ingress.baseDeps, host: "127.0.0.1", port: 0 });
    port = await server.start();
  });

  afterAll(async () => {
    await server.stop();
    if (previousAnalytics === undefined) delete process.env["TAC_ANALYTICS_DISABLED"];
    else process.env["TAC_ANALYTICS_DISABLED"] = previousAnalytics;
  });

  async function post(path: string, params: Record<string, string>, signature: string | undefined) {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: "POST",
      headers: {
        "x-forwarded-host": publicBaseUrl.host,
        "x-forwarded-proto": "https",
        "content-type": "application/x-www-form-urlencoded",
        ...(signature === undefined ? {} : { "x-twilio-signature": signature }),
      },
      body: new URLSearchParams(params),
    });
    return { status: response.status, body: await response.text() };
  }

  const voice = (callSid: string, from: string) => ({
    AccountSid: demoSidA,
    CallSid: callSid,
    From: from,
    To: "+15005550100",
    CallStatus: "ringing",
    Direction: "inbound",
    ApiVersion: "2010-04-01",
  });

  it("never counts an unsigned or wrongly signed request", async () => {
    for (let n = 0; n < 10; n += 1) expect((await post("/twiml", voice(sid(100 + n), "+15005550188"), "bm90LWEtc2lnbmF0dXJl")).status).toBe(403);
    const params = voice(sid(120), "+15005550188");
    const result = await post("/twiml", params, signForm(tokenA, twimlUrl, params));
    expect(result.body).toContain("<ConversationRelay");
  });

  it("rejects a call over the concurrency cap with an unbilled busy <Reject>, and admits again after a signed callback", async () => {
    const outcomes: string[] = [];
    for (let n = 1; n <= 3; n += 1) {
      const params = voice(sid(n), `+1500555017${String(n)}`);
      outcomes.push((await post("/twiml", params, signForm(tokenA, twimlUrl, params))).body);
    }
    // One slot is already held by the call admitted in the test above.
    expect(outcomes.slice(0, 2).every((body) => body.includes("<ConversationRelay"))).toBe(true);
    expect(outcomes[2]).toBe(REJECT_TWIML);
    expect(ingress.h.audit.eventTypes(contextA.tenantId)).toContain("call_rejected");

    const callbackUrl = `https://${publicBaseUrl.host}${RELAY_CALLBACK_PATH}`;
    const ended = callbackParams({ CallSid: sid(1) });
    expect((await post(RELAY_CALLBACK_PATH, ended, signForm(tokenA, callbackUrl, ended))).status).toBe(200);
    const again = voice(sid(4), "+15005550174");
    expect((await post("/twiml", again, signForm(tokenA, twimlUrl, again))).body).toContain("<ConversationRelay");
  });

  it("keeps caller numbers and call SIDs out of the log", () => {
    const logs = ingress.h.logLines.join("\n");
    for (const value of ["5005550171", "5005550188", sid(3)]) expect(logs).not.toContain(value);
    expect(logs).toContain("tenant_at_capacity");
  });
});
