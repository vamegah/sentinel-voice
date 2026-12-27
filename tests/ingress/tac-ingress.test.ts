// T-031: the TAC SDK multi-tenant server, started on 127.0.0.1 and driven with signed fixture requests.
// Covers the acceptance criteria: a bad or missing signature is rejected and an unknown Account SID gets
// 403, on the TwiML route, the WebSocket upgrade and the <Connect action> callback. Then one call is run
// over the WebSocket the way Conversation Relay would (messages from contracts/asyncapi/conversation-relay.json).
// No request leaves the machine; nothing calls Twilio.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { RELAY_CALLBACK_PATH, hangupTwiml } from "../../src/ingress/relay-callback.js";
import { KEYPAD_PAUSE_MS } from "../../src/ingress/input.js";
import { NO_INPUT_MS, estimateSpeechMs } from "../../src/ingress/no-input.js";
import { CALL_TIME_LIMIT_TEXT } from "../../src/ingress/relay-config.js";
import { createTacIngress, type TacIngress } from "../../src/ingress/tac-ingress.js";
import type { HandleOutcome } from "../../src/orchestrator/call-orchestrator.js";
import { configA, contextA, contextB } from "../orchestrator/harness.js";
import { callSid, callbackParams, createIngressHarness, demoSidA, demoSidB, publicBaseUrl, signForm, tokenA, tokenB, unknownSid } from "./ingress-harness.js";

const host = publicBaseUrl.host;
const forwarded = { "x-forwarded-host": host, "x-forwarded-proto": "https" };
const asyncapi = JSON.parse(readFileSync(join(process.cwd(), "contracts", "asyncapi", "conversation-relay.json"), "utf8")) as {
  components: { messages: Record<string, { payload: Record<string, unknown> }> };
};
const ajv = new Ajv2020({ strict: false });
const outboundValid = {
  text: ajv.compile(asyncapi.components.messages["text"]?.payload ?? {}),
  end: ajv.compile(asyncapi.components.messages["end"]?.payload ?? {}),
};

function voiceParams(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AccountSid: demoSidA,
    CallSid: callSid,
    From: "+15005550199",
    To: "+15005550100",
    CallStatus: "ringing",
    Direction: "inbound",
    ApiVersion: "2010-04-01",
    ...overrides,
  };
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("TAC ingress server (loopback)", () => {
  const ingress = createIngressHarness();
  const handled: { callSid: string; kind: string; outcome: HandleOutcome | undefined }[] = [];
  let server: TacIngress;
  let port = 0;
  const previousAnalytics = process.env["TAC_ANALYTICS_DISABLED"];

  beforeAll(async () => {
    process.env["TAC_ANALYTICS_DISABLED"] = "true";
    server = createTacIngress({
      ...ingress.baseDeps,
      host: "127.0.0.1",
      port: 0,
      onEventHandled: (sid, kind, outcome) => handled.push({ callSid: sid, kind, outcome }),
    });
    port = await server.start();
  });

  afterAll(async () => {
    await server.stop();
    if (previousAnalytics === undefined) delete process.env["TAC_ANALYTICS_DISABLED"];
    else process.env["TAC_ANALYTICS_DISABLED"] = previousAnalytics;
  });

  async function postForm(path: string, params: Record<string, string>, signature: string | undefined) {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: "POST",
      headers: { ...forwarded, "content-type": "application/x-www-form-urlencoded", ...(signature === undefined ? {} : { "x-twilio-signature": signature }) },
      body: new URLSearchParams(params),
    });
    return { status: response.status, body: await response.text() };
  }

  const twimlUrl = `https://${host}/twiml`;

  describe("incoming-call TwiML route", () => {
    it("answers a correctly signed request with Conversation Relay TwiML for the tenant", async () => {
      const params = voiceParams();
      const result = await postForm("/twiml", params, signForm(tokenA, twimlUrl, params));
      expect(result.status).toBe(200);
      expect(result.body).toContain(`<Connect action="https://${host}${RELAY_CALLBACK_PATH}">`);
      expect(result.body).toContain(`url="wss://${host}/ws?accountSid=${demoSidA}"`);
      expect(result.body).toContain(`welcomeGreeting="${configA.consent_text}"`);
      expect(result.body).toContain('dtmfDetection="true"');
    });

    it("carries the tenant's relay tuning, reconnect and keypad settings (T-032)", async () => {
      const params = voiceParams();
      const { body } = await postForm("/twiml", params, signForm(tokenA, twimlUrl, params));
      // Tenant A: interrupt_sensitivity low, turn_min_silence_ms 700, ignore_backchannel true.
      for (const attribute of [
        'interruptible="any"',
        'interruptSensitivity="low"',
        'ignoreBackchannel="true"',
        'reportInputDuringAgentSpeech="dtmf"',
        'partialPrompts="true"',
        'speechTimeout="1000"',
        'turnDetection="true"',
        'turnMinSilence="700"',
        'applicationReconnect="true"',
      ]) {
        expect(body).toContain(attribute);
      }
    });

    it.each([
      ["missing", undefined],
      ["wrong", "bm90LWEtc2lnbmF0dXJl"],
    ])("rejects a %s signature with 403", async (_label, signature) => {
      const result = await postForm("/twiml", voiceParams(), signature);
      expect(result.status).toBe(403);
      expect(result.body).not.toContain("<Response>");
    });

    it("rejects an unknown Account SID with 403", async () => {
      const params = voiceParams({ AccountSid: unknownSid });
      const result = await postForm("/twiml", params, signForm(tokenA, twimlUrl, params));
      expect(result.status).toBe(403);
    });

    it("rejects a request for tenant B signed with tenant A's token, and accepts B's own", async () => {
      const params = voiceParams({ AccountSid: demoSidB, To: "+15005550102" });
      expect((await postForm("/twiml", params, signForm(tokenA, twimlUrl, params))).status).toBe(403);
      expect((await postForm("/twiml", params, signForm(tokenB, twimlUrl, params))).status).toBe(200);
    });

    it("rejects a call to a number the tenant does not own with <Reject/>", async () => {
      const params = voiceParams({ To: "+15005550177" });
      const result = await postForm("/twiml", params, signForm(tokenA, twimlUrl, params));
      expect(result.body).toContain("<Reject/>");
    });
  });

  describe("Conversation Relay WebSocket", () => {
    const wsUrl = `wss://${host}/ws`;

    function connect(signature: string | undefined, accountSid = demoSidA): Promise<{ socket: WebSocket; received: Record<string, unknown>[] } | number> {
      return new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/ws?accountSid=${accountSid}`, {
          headers: { ...forwarded, ...(signature === undefined ? {} : { "x-twilio-signature": signature }) },
        });
        const received: Record<string, unknown>[] = [];
        socket.on("message", (data: Buffer) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
        socket.on("open", () => resolve({ socket, received }));
        socket.on("unexpected-response", (_request, response) => {
          resolve(response.statusCode ?? 0);
          socket.terminate();
        });
        socket.on("error", reject);
      });
    }

    it("refuses an upgrade without a signature, with a wrong one, or for an unknown Account SID", async () => {
      expect(await connect(undefined)).toBe(403);
      expect(await connect("bm90LWEtc2lnbmF0dXJl")).toBe(403);
      expect(await connect(signForm(tokenA, wsUrl, { accountSid: unknownSid }), unknownSid)).toBe(403);
    });

    it("runs consent, keypad and spoken ID turns of a call, then ends it from the signed callback", async () => {
      const opened = await connect(signForm(tokenA, wsUrl, { accountSid: demoSidA }));
      if (typeof opened === "number") throw new Error(`upgrade refused with ${String(opened)}`);
      const { socket, received } = opened;
      socket.send(
        JSON.stringify({
          type: "setup",
          sessionId: `VX${"0".repeat(32)}`,
          accountSid: demoSidA,
          callSid,
          from: "+15005550199",
          to: "+15005550100",
          direction: "inbound",
          callType: "PSTN",
          callStatus: "RINGING",
        }),
      );
      await waitFor(() => handled.find((entry) => entry.kind === "connected"));
      // The consent prompt is the TwiML welcome greeting, so nothing is sent for it.
      expect(received).toEqual([]);

      socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await waitFor(() => (received.length >= 1 ? true : undefined));
      expect(received[0]).toEqual({ type: "text", token: "Please say or enter your four-digit employee ID.", last: true });

      socket.send(JSON.stringify({ type: "prompt", voicePrompt: "zero four two seven", lang: "en-US", last: true }));
      await waitFor(() => (received.length >= 2 ? true : undefined));
      expect(received[1]).toEqual({ type: "text", token: "Where did this happen?", last: true });
      for (const message of received) expect(outboundValid.text(message)).toBe(true);

      const stored = await ingress.h.deps.sessions.getCall(contextA, callSid);
      expect(stored?.session.fsm.name).toBe("Collecting");
      expect(stored?.session.correlationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8/);
      expect(await ingress.h.deps.sessions.getCall(contextB, callSid)).toBeUndefined();

      const callbackUrl = `https://${host}${RELAY_CALLBACK_PATH}`;
      const params = callbackParams();
      expect(await postForm(RELAY_CALLBACK_PATH, params, "bm90LWEtc2lnbmF0dXJl")).toEqual({ status: 403, body: "Forbidden" });
      expect(await postForm(RELAY_CALLBACK_PATH, params, signForm(tokenA, callbackUrl, params))).toEqual({ status: 200, body: hangupTwiml });
      expect((await ingress.h.deps.sessions.getCall(contextA, callSid))?.session.fsm.name).toBe("Abandoned");

      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.close();
      await closed;
      await waitFor(() => (ingress.liveCalls.size === 0 ? true : undefined));
      // Closing the socket cancels the call cap.
      expect(ingress.scheduler.active).toBe(0);
    });

    it("submits a partially typed ID after a keypad pause (T-035)", async () => {
      const pauseSid = `CA${"0".repeat(31)}3`;
      const opened = await connect(signForm(tokenA, wsUrl, { accountSid: demoSidA }));
      if (typeof opened === "number") throw new Error(`upgrade refused with ${String(opened)}`);
      const { socket, received } = opened;
      socket.send(
        JSON.stringify({
          type: "setup",
          sessionId: `VX${"0".repeat(31)}3`,
          accountSid: demoSidA,
          callSid: pauseSid,
          from: "+15005550199",
          to: "+15005550100",
          direction: "inbound",
          callType: "PSTN",
          callStatus: "RINGING",
        }),
      );
      socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await waitFor(() => (received.length >= 1 ? true : undefined));
      socket.send(JSON.stringify({ type: "dtmf", digit: "0" }));
      socket.send(JSON.stringify({ type: "dtmf", digit: "4" }));
      await waitFor(() => (handled.filter((entry) => entry.callSid === pauseSid && entry.kind === "dtmf").length >= 3 ? true : undefined));
      // Nothing is said while the ID is being typed.
      expect(received).toHaveLength(1);
      ingress.scheduler.runDelay(KEYPAD_PAUSE_MS);
      await waitFor(() => (received.length >= 2 ? true : undefined));
      expect(received[1]).toEqual({ type: "text", token: "I could not verify that ID. Please enter your four-digit employee ID on the keypad.", last: true });
      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.close();
      await closed;
    });

    it("ends a call at the time cap with a fixed notice and an end message (D-14)", async () => {
      const capSid = `CA${"0".repeat(31)}2`;
      const opened = await connect(signForm(tokenA, wsUrl, { accountSid: demoSidA }));
      if (typeof opened === "number") throw new Error(`upgrade refused with ${String(opened)}`);
      const { socket, received } = opened;
      socket.send(
        JSON.stringify({
          type: "setup",
          sessionId: `VX${"0".repeat(31)}2`,
          accountSid: demoSidA,
          callSid: capSid,
          from: "+15005550199",
          to: "+15005550100",
          direction: "inbound",
          callType: "PSTN",
          callStatus: "RINGING",
        }),
      );
      await waitFor(() => (ingress.scheduler.active === 1 ? true : undefined));
      // The deadline is measured from the stored call start: the full 300 s on the fake clock.
      expect(ingress.scheduler.pending.at(-1)?.delayMs).toBe(300_000);
      socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await waitFor(() => (received.length >= 1 ? true : undefined));

      ingress.scheduler.runAll();
      await waitFor(() => (received.length >= 3 ? true : undefined));
      expect(received[1]).toEqual({ type: "text", token: CALL_TIME_LIMIT_TEXT, last: true });
      expect(received[2]).toEqual({ type: "end" });
      expect(outboundValid.end(received[2])).toBe(true);

      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.close();
      await closed;
    });

    it("re-prompts a silent caller, waits while a partial prompt shows speech, and ends an abandoned call (A-D1)", async () => {
      const quietSid = `CA${"0".repeat(31)}4`;
      const timers = ingress.noInputScheduler;
      const opened = await connect(signForm(tokenA, wsUrl, { accountSid: demoSidA }));
      if (typeof opened === "number") throw new Error(`upgrade refused with ${String(opened)}`);
      const { socket, received } = opened;
      socket.send(
        JSON.stringify({
          type: "setup",
          sessionId: `VX${"0".repeat(31)}4`,
          accountSid: demoSidA,
          callSid: quietSid,
          from: "+15005550199",
          to: "+15005550100",
          direction: "inbound",
          callType: "PSTN",
          callStatus: "RINGING",
        }),
      );
      await waitFor(() => handled.find((entry) => entry.callSid === quietSid && entry.kind === "connected"));
      // The consent greeting starts the timer: its estimated speaking time plus the no-input period.
      expect(timers.pending.filter((entry) => !entry.cancelled).at(-1)?.delayMs).toBe(estimateSpeechMs(configA.consent_text) + NO_INPUT_MS);

      const askId = "Please say or enter your four-digit employee ID.";
      socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
      await waitFor(() => (received.length >= 1 ? true : undefined));
      expect(received[0]).toEqual({ type: "text", token: askId, last: true });

      // Silence while authenticating: the ID question is asked again.
      expect(timers.runLatest()).toBe(estimateSpeechMs(askId) + NO_INPUT_MS);
      await waitFor(() => (received.length >= 2 ? true : undefined));
      expect(received[1]).toEqual({ type: "text", token: askId, last: true });

      socket.send(JSON.stringify({ type: "prompt", voicePrompt: "zero four two seven", lang: "en-US", last: true }));
      await waitFor(() => (received.length >= 3 ? true : undefined));
      expect(received[2]).toEqual({ type: "text", token: "Where did this happen?", last: true });
      expect(timers.active).toBe(1);

      // A partial prompt means the caller is talking: the timer stops, and nothing is said.
      socket.send(JSON.stringify({ type: "prompt", voicePrompt: "it was at the", last: false }));
      await waitFor(() => (timers.active === 0 ? true : undefined));
      socket.send(JSON.stringify({ type: "prompt", voicePrompt: "it was at the Bay 4 loading dock", lang: "en-US", last: true }));
      await waitFor(() => (received.length >= 4 ? true : undefined));
      expect(timers.active).toBe(1);

      // Collecting: two "are you still there?" prompts, then the third silence ends the call as abandoned.
      timers.runLatest();
      await waitFor(() => (received.length >= 5 ? true : undefined));
      expect(received[4]).toEqual({ type: "text", token: "Are you still there?", last: true });
      timers.runLatest();
      await waitFor(() => (received.length >= 6 ? true : undefined));
      expect(received[5]).toEqual({ type: "text", token: "Are you still there?", last: true });
      timers.runLatest();
      await waitFor(() => (received.length >= 7 ? true : undefined));
      expect(received[6]).toEqual({ type: "end" });
      expect((await ingress.h.deps.sessions.getCall(contextA, quietSid))?.session.fsm.name).toBe("Abandoned");
      // Ending the call stops the timer.
      expect(timers.active).toBe(0);

      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.close();
      await closed;
    });
  });

  it("checks signatures against the configured public URL whatever host headers arrive", async () => {
    const params = voiceParams({ CallSid: `CA${"0".repeat(31)}5` });
    const signature = signForm(tokenA, twimlUrl, params);
    const viaTunnel = await fetch(`http://127.0.0.1:${String(port)}/twiml`, {
      method: "POST",
      headers: { host: "localhost:8000", "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
      body: new URLSearchParams(params),
    });
    expect(viaTunnel.status).toBe(200);
    const attackerParams = voiceParams({ CallSid: `CA${"0".repeat(31)}6` });
    const forged = await fetch(`http://127.0.0.1:${String(port)}/twiml`, {
      method: "POST",
      headers: {
        "x-forwarded-host": "attacker.example.test",
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signForm(tokenA, "https://attacker.example.test/twiml", attackerParams),
      },
      body: new URLSearchParams(attackerParams),
    });
    expect(forged.status).toBe(403);
  });

  it("keeps auth tokens, Account SIDs, call SIDs and caller numbers out of the service log", () => {
    const logs = ingress.h.logLines.join("\n");
    for (const secret of [tokenA, tokenB, demoSidA, demoSidB, callSid, "5005550199"]) expect(logs).not.toContain(secret);
  });

  it("refuses to start with TAC analytics enabled (D-10)", () => {
    process.env["TAC_ANALYTICS_DISABLED"] = "false";
    try {
      expect(() =>
        createTacIngress(ingress.baseDeps),
      ).toThrow(RangeError);
    } finally {
      process.env["TAC_ANALYTICS_DISABLED"] = "true";
    }
  });

  it.each([29, 301, 120.5])("refuses a call cap of %s seconds", (maxCallSeconds) => {
    expect(() => createTacIngress({ ...ingress.baseDeps, maxCallSeconds })).toThrow(RangeError);
  });

  it("refuses a public base URL with a path, which signature checks would not match", () => {
    expect(() =>
      createTacIngress({ ...ingress.baseDeps, publicBaseUrl: new URL("https://voice.example.test/base") }),
    ).toThrow(RangeError);
  });
});
