// T-031: the <Connect action> callback handler with signed fixture requests (form and JSON). No network.
import { describe, expect, it } from "vitest";
import { CallEventDispatcher } from "../../src/ingress/dispatch.js";
import { RELAY_CALLBACK_PATH, createRelayCallbackHandler, hangupTwiml, type RelayCallbackRequest } from "../../src/ingress/relay-callback.js";
import { connectedEvent } from "../../src/ingress/relay-events.js";
import type { RelaySink } from "../../src/ingress/relay-output.js";
import { callRefFor } from "../../src/orchestrator/call-orchestrator.js";
import { configA, contextA } from "../orchestrator/harness.js";
import { callSid, callbackParams, createIngressHarness, demoSidB, publicBaseUrl, signForm, signJson, tokenA, tokenB, unknownSid } from "./ingress-harness.js";

const url = `${publicBaseUrl.origin}${RELAY_CALLBACK_PATH}`;
const silentSink: RelaySink = { sendText: () => Promise.resolve(), sendEnd: () => Promise.resolve() };

async function setup() {
  const ingress = createIngressHarness();
  const dispatcher = new CallEventDispatcher(ingress.orchestrator, ingress.h.deps.logger);
  const handler = createRelayCallbackHandler({
    publicBaseUrl,
    tenants: ingress.tenants,
    secrets: ingress.secrets,
    dispatcher,
    ids: ingress.h.deps.ids,
    logger: ingress.h.deps.logger,
  });
  // A call in progress for tenant A: connected, consent prompt pending.
  const tenantA = await ingress.tenants.resolveByAccountSid(configA.twilio_account_sid, "0f1e2d3c-4b5a-4968-8776-655443322110");
  ingress.liveCalls.open(callRefFor(configA.tenant_id, callSid), silentSink, { welcomeGreeting: configA.consent_text });
  expect(await dispatcher.dispatch(tenantA, callSid, connectedEvent(ingress.h.deps.ids))).toEqual({ status: "handled", state: "ConsentPending" });
  const state = async () => (await ingress.h.deps.sessions.getCall(contextA, callSid))?.session.fsm.name;
  return { ...ingress, handler, state };
}

const form = (params: Record<string, string>, signature: string | undefined, path = RELAY_CALLBACK_PATH): RelayCallbackRequest => ({
  url: path,
  signature,
  body: { kind: "form", params },
});

describe("relay callback: authentication", () => {
  it("accepts a correctly signed form callback, ends the session and answers with hang-up TwiML", async () => {
    const t = await setup();
    const params = callbackParams();
    const result = await t.handler(form(params, signForm(tokenA, url, params)));
    expect(result).toEqual({ status: 200, contentType: "text/xml", body: hangupTwiml });
    expect(await t.state()).toBe("Abandoned");
    expect(t.h.audit.eventTypes(configA.tenant_id)).toContain("call_abandoned");
  });

  it.each([
    ["a missing signature", undefined],
    ["an empty signature", ""],
    ["a wrong signature", "bm90LWEtc2lnbmF0dXJl"],
  ])("rejects %s with 403 and changes nothing", async (_label, signature) => {
    const t = await setup();
    const result = await t.handler(form(callbackParams(), signature));
    expect(result.status).toBe(403);
    expect(await t.state()).toBe("ConsentPending");
  });

  it("rejects a callback signed for another URL or with altered parameters", async () => {
    const t = await setup();
    const params = callbackParams();
    expect((await t.handler(form(params, signForm(tokenA, "https://attacker.example.test/conversation-relay-callback", params)))).status).toBe(403);
    const signature = signForm(tokenA, url, params);
    expect((await t.handler(form({ ...params, SessionStatus: "failed" }, signature))).status).toBe(403);
    expect(await t.state()).toBe("ConsentPending");
  });

  it("answers an unknown Account SID exactly like a bad signature", async () => {
    const t = await setup();
    const params = callbackParams({ AccountSid: unknownSid });
    const unknown = await t.handler(form(params, signForm(tokenA, url, params)));
    const bad = await t.handler(form(callbackParams(), "bm90LWEtc2lnbmF0dXJl"));
    expect(unknown).toEqual({ status: 403, contentType: "text/plain", body: "Forbidden" });
    expect(bad).toEqual(unknown);
  });

  it("does not let one tenant's auth token sign a request for another tenant", async () => {
    const t = await setup();
    const params = callbackParams({ AccountSid: demoSidB });
    expect((await t.handler(form(params, signForm(tokenA, url, params)))).status).toBe(403);
    expect((await t.handler(form(params, signForm(tokenB, url, params)))).status).toBe(200);
    // Tenant B's callback for the same call SID does not touch tenant A's call.
    expect(await t.state()).toBe("ConsentPending");
  });

  it("rejects a body without a usable Account SID before any lookup", async () => {
    const t = await setup();
    const params = callbackParams({ AccountSid: "not-a-sid" });
    expect((await t.handler(form(params, signForm(tokenA, url, params)))).status).toBe(403);
    expect(t.secrets.lookups).toHaveLength(0);
  });
});

describe("relay callback: JSON bodies", () => {
  it("accepts a signed JSON callback that carries bodySHA256", async () => {
    const t = await setup();
    const raw = JSON.stringify(callbackParams());
    const signed = signJson(tokenA, url, raw);
    const path = signed.url.slice(publicBaseUrl.origin.length);
    const result = await t.handler({ url: path, signature: signed.signature, body: { kind: "json", raw } });
    expect(result.status).toBe(200);
    expect(await t.state()).toBe("Abandoned");
  });

  it("rejects a JSON callback without bodySHA256, or with a body that does not match it", async () => {
    const t = await setup();
    const raw = JSON.stringify(callbackParams());
    const plainSignature = signForm(tokenA, url, {});
    expect((await t.handler({ url: RELAY_CALLBACK_PATH, signature: plainSignature, body: { kind: "json", raw } })).status).toBe(403);
    const signed = signJson(tokenA, url, raw);
    const path = signed.url.slice(publicBaseUrl.origin.length);
    const altered = JSON.stringify(callbackParams({ SessionStatus: "failed" }));
    expect((await t.handler({ url: path, signature: signed.signature, body: { kind: "json", raw: altered } })).status).toBe(403);
    expect(await t.state()).toBe("ConsentPending");
  });
});

describe("relay callback: payload and delivery", () => {
  it("rejects a signed callback that breaks the contract with 400", async () => {
    const t = await setup();
    const params = callbackParams({ SessionStatus: "paused" });
    expect((await t.handler(form(params, signForm(tokenA, url, params)))).status).toBe(400);
    expect(await t.state()).toBe("ConsentPending");
  });

  it("handles a retried callback once", async () => {
    const t = await setup();
    const params = callbackParams();
    const request = form(params, signForm(tokenA, url, params));
    await t.handler(request);
    const auditCount = t.h.audit.eventTypes(configA.tenant_id).length;
    expect((await t.handler(request)).status).toBe(200);
    expect(t.h.audit.eventTypes(configA.tenant_id)).toHaveLength(auditCount);
  });

  it("does not end the session yet for a handoff callback (the responder dial is T-040)", async () => {
    const t = await setup();
    const params = callbackParams({ SessionStatus: "ended", HandoffData: '{"reason_code":"critical_incident"}' });
    const result = await t.handler(form(params, signForm(tokenA, url, params)));
    expect(result.body).toBe(hangupTwiml);
    expect(await t.state()).toBe("ConsentPending");
  });

  it("answers 503 when the tenant's auth token cannot be resolved", async () => {
    const t = await setup();
    const handler = createRelayCallbackHandler({
      publicBaseUrl,
      tenants: t.tenants,
      secrets: { resolve: () => Promise.reject(new Error("vault down")) },
      dispatcher: new CallEventDispatcher(t.orchestrator, t.h.deps.logger),
      ids: t.h.deps.ids,
      logger: t.h.deps.logger,
    });
    const params = callbackParams();
    expect((await handler(form(params, signForm(tokenA, url, params)))).status).toBe(503);
  });

  it("keeps tokens, signatures and Account SIDs out of the logs", async () => {
    const t = await setup();
    const params = callbackParams();
    const signature = signForm(tokenA, url, params);
    await t.handler(form(params, signature));
    await t.handler(form(params, "bm90LWEtc2lnbmF0dXJl"));
    const logs = t.h.logLines.join("\n");
    expect(logs).not.toContain(tokenA);
    expect(logs).not.toContain(signature);
    expect(logs).not.toMatch(/AC[0-9a-f]{32}/);
    expect(logs).not.toContain(callSid);
  });
});
