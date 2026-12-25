// T-037: abuse controls. Unit tests on AdmissionControl with the shared in-memory session store, and
// loopback tests on the TAC ingress: a call over a limit gets <Reject reason="busy"/> before any TwiML or
// session, an unsigned request never counts, and a signed callback gives the concurrency slot back.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdmissionControl, REJECT_TWIML, SLOT_MARGIN_SECONDS, callerHash } from "../../src/abuse/admission.js";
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

function setup(limits = { callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300 }) {
  const clock = new FakeClock("2027-01-02T10:00:00.000Z");
  const sessions = new InMemorySessionStore(new SessionBacking(), clock);
  const audit = new FakeAudit();
  const lines: string[] = [];
  const admission = new AdmissionControl({ sessions, audit, logger: createLogger({ level: "trace", clock, sink: (line) => lines.push(line) }), limits });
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

  it("refuses limits that are not positive whole numbers", () => {
    expect(() => setup({ callerCallsPerHour: 0, maxConcurrentCalls: 3, maxCallSeconds: 300 })).toThrow(RangeError);
    expect(() => setup({ callerCallsPerHour: 5, maxConcurrentCalls: 1.5, maxCallSeconds: 300 })).toThrow(RangeError);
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
