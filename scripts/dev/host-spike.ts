// Hosting spike (T-004a; decision 0016 A, kept by decision 0023 H): drives a deployed voice service with self-signed synthetic Twilio requests,
// the way tests/ingress/tac-ingress.test.ts does on loopback. No Twilio, no LLM, no spend. Run after `npm run build`:
//   npm run spike:host             checks 1 to 5
//   npm run spike:host -- --hold   also holds one socket open and reports when the platform closes it (up to 330 s)
// Environment (put it in an untracked .env.spike; git ignores .env.*):
//   SPIKE_BASE_URL        the deployment's https origin; must equal SENTINEL_PUBLIC_BASE_URL in that deployment
//   SPIKE_ACCOUNT_SID     the synthetic Account SID seeded as SENTINEL_DEMO_ACCOUNT_SID (not a real Twilio account)
//   SPIKE_AUTH_TOKEN      the synthetic auth token set as SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN in that deployment
//   SPIKE_BYPASS_SECRET   optional: Vercel "Protection Bypass for Automation" secret, sent as a header (Vercel only)
// Prints statuses, timings and pass or fail only; never the URL's secrets, the SID, the token or the bypass secret.
import { randomBytes } from "node:crypto";
import twilio from "twilio";
import WebSocket from "ws";

interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

function env(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") {
    process.stderr.write(`SV-SPIKE-001 Set ${name}.\n`);
    process.exit(2);
  }
  return value;
}

const base = new URL(env("SPIKE_BASE_URL"));
const accountSid = env("SPIKE_ACCOUNT_SID");
const authToken = env("SPIKE_AUTH_TOKEN");
const bypass = process.env["SPIKE_BYPASS_SECRET"]?.trim() ?? "";
const extra: Record<string, string> = bypass === "" ? {} : { "x-vercel-protection-bypass": bypass };
const host = base.host;
// A fresh synthetic call SID per run, built at runtime (no SID-shaped value in the repository).
const callSid = `CA${randomBytes(16).toString("hex")}`;
const sign = (url: string, params: Record<string, string>): string => twilio.getExpectedTwilioSignature(authToken, url, params);

async function postForm(path: string, params: Record<string, string>, signature: string | undefined): Promise<{ status: number; body: string; ms: number }> {
  const started = Date.now();
  const response = await fetch(`https://${host}${path}`, {
    method: "POST",
    headers: { ...extra, "content-type": "application/x-www-form-urlencoded", ...(signature === undefined ? {} : { "x-twilio-signature": signature }) },
    body: new URLSearchParams(params),
  });
  return { status: response.status, body: await response.text(), ms: Date.now() - started };
}

function connect(signature: string | undefined): Promise<{ socket: WebSocket; received: Record<string, unknown>[]; openedAt: number } | number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`wss://${host}/ws?accountSid=${accountSid}`, { headers: { ...extra, ...(signature === undefined ? {} : { "x-twilio-signature": signature }) } });
    const received: Record<string, unknown>[] = [];
    socket.on("message", (data: Buffer) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
    socket.on("open", () => resolve({ socket, received, openedAt: Date.now() }));
    socket.on("unexpected-response", (_request, response) => {
      resolve(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.on("error", reject);
  });
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

async function main(): Promise<number> {
  const checks: Check[] = [];
  const voice = { AccountSid: accountSid, CallSid: callSid, From: "+15005550199", To: "+15005550100", CallStatus: "ringing", Direction: "inbound", ApiVersion: "2010-04-01" };

  // 1. Signature checks survive Vercel's proxy: unsigned refused, signed answered with relay TwiML for this host.
  const unsigned = await postForm("/twiml", voice, undefined);
  checks.push({ name: "1 unsigned POST /twiml refused", pass: unsigned.status === 403, detail: `status ${String(unsigned.status)}` });
  const twiml = await postForm("/twiml", voice, sign(`https://${host}/twiml`, voice));
  const relayUrlOk = twiml.body.includes(`url="wss://${host}/ws?accountSid=`);
  checks.push({ name: "2 signed POST /twiml answered with Conversation Relay TwiML", pass: twiml.status === 200 && relayUrlOk, detail: `status ${String(twiml.status)}, ${String(twiml.ms)} ms, relay URL on this host: ${String(relayUrlOk)}` });

  // 2. WebSocket upgrade through the proxy: unsigned refused, signed opened and a message routed to the agent.
  const wsUrl = `wss://${host}/ws`;
  const refused = await connect(undefined).catch(() => -1);
  checks.push({ name: "3 unsigned /ws upgrade refused", pass: refused === 403, detail: typeof refused === "number" ? `status ${String(refused)}` : "opened (should not)" });
  if (typeof refused !== "number") refused.socket.terminate();
  const opened = await connect(sign(wsUrl, { accountSid })).catch(() => -1);
  if (typeof opened === "number") {
    checks.push({ name: "4 signed /ws upgrade opens and the agent answers", pass: false, detail: `upgrade refused or failed (${String(opened)})` });
  } else {
    const { socket, received, openedAt } = opened;
    socket.send(JSON.stringify({ type: "setup", sessionId: `VX${randomBytes(16).toString("hex")}`, accountSid, callSid, from: "+15005550199", to: "+15005550100", direction: "inbound", callType: "PSTN", callStatus: "RINGING" }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    const answered = await waitFor(() => received.some((message) => message["type"] === "text"), 10_000);
    const first = received.find((message) => message["type"] === "text");
    checks.push({ name: "4 signed /ws upgrade opens and the agent answers", pass: answered && first?.["token"] === "Please say or enter your four-digit employee ID.", detail: answered ? "consent accepted, ID prompt received" : "no reply within 10 s" });

    if (process.argv.includes("--hold")) {
      // 3. How long the platform keeps a held socket (Hobby maximum duration 300 s; INT-27). Our call cap may end it first.
      // The call cap ends a call by sending Conversation Relay an "end" message (Twilio then closes the socket);
      // a platform limit closes the socket itself. Either ends the hold.
      const before = received.length;
      const closed = await new Promise<{ how: "end" | "close" | "none"; seconds: number }>((resolve) => {
        const timer = setTimeout(() => resolve({ how: "none", seconds: (Date.now() - openedAt) / 1000 }), 330_000);
        const poll = setInterval(() => {
          if (received.slice(before).some((message) => message["type"] === "end")) {
            clearTimeout(timer);
            clearInterval(poll);
            resolve({ how: "end", seconds: (Date.now() - openedAt) / 1000 });
          }
        }, 250);
        socket.once("close", () => {
          clearTimeout(timer);
          clearInterval(poll);
          resolve({ how: "close", seconds: (Date.now() - openedAt) / 1000 });
        });
      });
      socket.close();
      const detail =
        closed.how === "end" ? `agent sent "end" (call cap) after ${closed.seconds.toFixed(1)} s` : closed.how === "close" ? `socket closed by the platform after ${closed.seconds.toFixed(1)} s` : "nothing ended the call within 330 s";
      checks.push({ name: "hold: the call cap or the platform ends a held call", pass: closed.how !== "none", detail });
    } else {
      socket.close();
    }
  }

  // 4. The signed <Connect action> callback, which may reach another instance: state must come from the shared store.
  const callback = { AccountSid: accountSid, CallSid: callSid, CallStatus: "completed", From: "+15005550199", To: "+15005550100", Direction: "inbound", SessionId: `VX${"0".repeat(32)}`, SessionStatus: "completed", SessionDuration: "35" };
  const ended = await postForm("/conversation-relay-callback", callback, sign(`https://${host}/conversation-relay-callback`, callback));
  checks.push({ name: "5 signed relay callback ends the call", pass: ended.status === 200 && ended.body.includes("<Hangup"), detail: `status ${String(ended.status)}, ${String(ended.ms)} ms` });

  for (const check of checks) process.stdout.write(`${check.pass ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}\n`);
  return checks.every((check) => check.pass) ? 0 : 1;
}

process.exitCode = await main();
