// T-040 on the TAC ingress (loopback, signed fixtures; no Twilio traffic): a critical incident over the
// WebSocket ends the Conversation Relay session with IDs-only handoff data, the signed <Connect action>
// callback is answered with the responder <Dial>, Twilio's whisper request gets the summary, and the dial
// result decides between a normal end and the failure fallback. Unsigned requests to the new routes get 403.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HANDOFF_DIAL_RESULT_PATH, HANDOFF_WHISPER_PATH } from "../../src/ingress/handoff-routes.js";
import { RELAY_CALLBACK_PATH } from "../../src/ingress/relay-callback.js";
import { createTacIngress, type TacIngress } from "../../src/ingress/tac-ingress.js";
import { HANDOFF_FAILED_TEXT } from "../../src/orchestrator/handoff.js";
import { contextA, extract } from "../orchestrator/harness.js";
import { callbackParams, createIngressHarness, demoSidA, publicBaseUrl, signForm, tokenA } from "./ingress-harness.js";

const handoffContract = new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(join(process.cwd(), "contracts", "schemas", "handoff-data.schema.json"), "utf8")) as Record<string, unknown>);
const host = publicBaseUrl.host;
const callSid = `CA${"0".repeat(31)}4`;
const responderLeg = `CA${"0".repeat(31)}5`;

describe("responder handoff (loopback)", () => {
  const ingress = createIngressHarness([extract({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" })]);
  let server: TacIngress;
  let port = 0;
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

  async function post(path: string, params: Record<string, string>, sign = true) {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(sign ? { "x-twilio-signature": signForm(tokenA, `https://${host}${path}`, params) } : {}) },
      body: new URLSearchParams(params),
    });
    return { status: response.status, body: await response.text() };
  }

  async function waitFor<T>(read: () => T | undefined): Promise<T> {
    const started = Date.now();
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() - started > 5000) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("runs a critical call from escalation to a failed dial with the fallback", async () => {
    // 1. A call over the WebSocket that the rules engine escalates.
    const twimlParams = { AccountSid: demoSidA, CallSid: callSid, From: "+15005550199", To: "+15005550100", CallStatus: "ringing", Direction: "inbound", ApiVersion: "2010-04-01" };
    expect((await post("/twiml", twimlParams)).body).toContain("<ConversationRelay");
    const received: Record<string, unknown>[] = [];
    const socket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws?accountSid=${demoSidA}`, { headers: { "x-twilio-signature": signForm(tokenA, `wss://${host}/ws`, { accountSid: demoSidA }) } });
      ws.on("message", (data: Buffer) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
    socket.send(JSON.stringify({ type: "setup", sessionId: `VX${"0".repeat(31)}4`, accountSid: demoSidA, callSid, from: "+15005550199", to: "+15005550100", direction: "inbound", callType: "PSTN", callStatus: "RINGING" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    for (const digit of "0427") socket.send(JSON.stringify({ type: "dtmf", digit }));
    await waitFor(() => (received.length >= 2 ? true : undefined));
    socket.send(JSON.stringify({ type: "prompt", voicePrompt: "there is a chemical leak at the tank farm right now", lang: "en-US", last: true }));
    const end = await waitFor(() => received.find((message) => message["type"] === "end"));
    expect(received.some((message) => message["token"] === "This sounds serious. I am connecting you to the on-call safety responder now.")).toBe(true);
    const handoffData = String(end["handoffData"]);
    expect(handoffContract(JSON.parse(handoffData))).toBe(true);
    expect(handoffData).not.toMatch(/5005550|0427|Tank farm/);

    // 2. The signed <Connect action> callback is answered with the responder <Dial>.
    const callback = callbackParams({ CallSid: callSid, SessionStatus: "ended", HandoffData: handoffData, To: "+15005550100" });
    expect((await post(RELAY_CALLBACK_PATH, callback, false)).status).toBe(403);
    const dial = await post(RELAY_CALLBACK_PATH, callback);
    expect(dial.body).toContain(`<Dial answerOnBridge="true" timeout="25" timeLimit="900" action="https://${host}${HANDOFF_DIAL_RESULT_PATH}" method="POST" callerId="+15005550100">`);
    expect(dial.body).toContain(`<Number url="https://${host}${HANDOFF_WHISPER_PATH}" method="POST">+15005550101</Number>`);

    // 3. Twilio fetches the whisper for the responder's leg.
    const whisperParams = { AccountSid: demoSidA, CallSid: responderLeg, ParentCallSid: callSid, CallStatus: "in-progress", Direction: "outbound-dial" };
    expect((await post(HANDOFF_WHISPER_PATH, whisperParams, false)).status).toBe(403);
    expect((await post(HANDOFF_WHISPER_PATH, whisperParams)).body).toContain("Severity S 1. Location: Tank farm. What happened: chemical leak.");

    // 4. Nobody answers: the caller hears the fallback and the responder is alerted.
    const result = { AccountSid: demoSidA, CallSid: callSid, DialCallStatus: "no-answer", DialCallSid: responderLeg };
    expect((await post(HANDOFF_DIAL_RESULT_PATH, result, false)).status).toBe(403);
    expect((await post(HANDOFF_DIAL_RESULT_PATH, result)).body).toContain(HANDOFF_FAILED_TEXT);
    expect(ingress.h.audit.eventTypes(contextA.tenantId)).toEqual(expect.arrayContaining(["escalation_decided", "ticket_created", "handoff_started", "handoff_failed"]));
    expect(ingress.h.notifier.notices.map((entry) => entry.notice.reasonCode)).toEqual(["critical_incident", "handoff_failed"]);
    expect(ingress.h.ticketing.created[0]?.payload["escalated"]).toBe(true);
    socket.close();
  });

  it("keeps caller numbers, call SIDs and report text out of the log", () => {
    const logs = ingress.h.logLines.join("\n");
    for (const value of ["5005550199", callSid, responderLeg, "Tank farm", "chemical leak"]) expect(logs).not.toContain(value);
  });
});
