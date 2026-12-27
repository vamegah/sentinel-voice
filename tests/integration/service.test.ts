// M2 composed service against the local PostgreSQL (decision 0003): seeds the demo tenant, starts the real
// service (buildService) on 127.0.0.1, and runs a signed call over the WebSocket through consent and a
// keypad employee ID checked in the employees table. Stops before the first model turn, so nothing calls
// OpenRouter. All values are synthetic. Runs only when SENTINEL_TEST_DATABASE_URL is set.
import { join } from "node:path";
import pg from "pg";
import twilio from "twilio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../../src/config/index.js";
import { REJECT_TWIML } from "../../src/abuse/admission.js";
import { DEMO_SECRET_PREFIX, DEMO_TENANT_ID, buildDemoTenant, seedDemoTenant } from "../../src/server/demo-tenant.js";
import { buildService, type Service } from "../../src/server/service.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_service";
const accountSid = `AC${"0".repeat(31)}7`;
const callSid = `CA${"0".repeat(31)}7`;
const authToken = "synthetic-auth-token-demo";
const host = "voice.example.test";

function urlFor(database: string, user?: string): string {
  const parsed = new URL(adminUrl ?? "postgresql://localhost/x");
  parsed.pathname = `/${database}`;
  if (user !== undefined) parsed.username = user;
  return parsed.toString();
}

const environment: Record<string, string> = {
  SENTINEL_DEMO_ACCOUNT_SID: accountSid,
  SENTINEL_DEMO_PHONE_NUMBER: "+15005550110",
  SENTINEL_DEMO_ON_CALL_NUMBER: "+15005550111",
  SENTINEL_DEMO_EMPLOYEE_ID: "2468",
  SENTINEL_DEMO_LLM_MODEL: "openai/gpt-4o-mini",
  SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY: "synthetic-employee-id-key",
  SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN: authToken,
  SENTINEL_SECRET_DEMO_TWILIO_API_KEY: "synthetic-api-key",
  SENTINEL_SECRET_DEMO_TWILIO_API_SECRET: "synthetic-api-secret",
  SENTINEL_PUBLIC_BASE_URL: `https://${host}`,
  TAC_ANALYTICS_DISABLED: "true",
  SENTINEL_TENANT_SECRET_PREFIXES: `${DEMO_TENANT_ID}=${DEMO_SECRET_PREFIX}`,
  SENTINEL_CALLER_CALLS_PER_HOUR: "2",
};

describe.skipIf(adminUrl === undefined)("composed voice service (integration)", () => {
  let ownerPool: pg.Pool;
  let service: Service | undefined;
  let port = 0;
  const lines: string[] = [];
  const previousAnalytics = process.env["TAC_ANALYTICS_DISABLED"];

  beforeAll(async () => {
    process.env["TAC_ANALYTICS_DISABLED"] = "true";
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: urlFor(testDatabase), max: 2 });
    await seedDemoTenant(ownerPool, join(process.cwd(), "db", "migrations"), buildDemoTenant(environment));
    // Seeding twice is safe.
    await seedDemoTenant(ownerPool, join(process.cwd(), "db", "migrations"), buildDemoTenant(environment));
    // Port 0 (any free port) is for tests only; the config itself requires 1 to 65535.
    const config = { ...loadConfig({ ...environment, DATABASE_URL: urlFor(testDatabase, "sentinel_app") }), host: "127.0.0.1", port: 0, adminPort: 0 };
    service = buildService(config, { rootDirectory: process.cwd(), environment, logSink: (line) => lines.push(line) });
    port = await service.start();
    if (port === 0) throw new Error("no port bound");
  });

  afterAll(async () => {
    await service?.stop();
    await ownerPool.end();
    if (previousAnalytics === undefined) delete process.env["TAC_ANALYTICS_DISABLED"];
    else process.env["TAC_ANALYTICS_DISABLED"] = previousAnalytics;
  });

  const voice = (sid: string, from: string) => ({ AccountSid: accountSid, CallSid: sid, From: from, To: "+15005550110", CallStatus: "ringing", Direction: "inbound", ApiVersion: "2010-04-01" });

  async function twiml(params: Record<string, string>) {
    const response = await fetch(`http://127.0.0.1:${String(port)}/twiml`, {
      method: "POST",
      headers: {
        "x-forwarded-host": host,
        "x-forwarded-proto": "https",
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(authToken, `https://${host}/twiml`, params),
      },
      body: new URLSearchParams(params),
    });
    return response.text();
  }

  it("answers the seeded tenant's number with its consent greeting and relay settings", async () => {
    const body = await twiml(voice(callSid, "+15005550199"));
    expect(body).toContain("<ConversationRelay");
    expect(body).toContain("welcomeGreeting=\"You have reached the SentinelVoice safety reporting line");
    expect(body).toContain('turnMinSilence="600"');
  });

  it("verifies a typed employee ID against the employees table", async () => {
    const received: Record<string, unknown>[] = [];
    const socket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws?accountSid=${accountSid}`, {
        headers: {
          "x-forwarded-host": host,
          "x-forwarded-proto": "https",
          "x-twilio-signature": twilio.getExpectedTwilioSignature(authToken, `wss://${host}/ws`, { accountSid }),
        },
      });
      ws.on("message", (data: Buffer) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
    const waitFor = async (count: number) => {
      const started = Date.now();
      while (received.length < count) {
        if (Date.now() - started > 8000) throw new Error(`timed out with ${JSON.stringify(received)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    socket.send(JSON.stringify({ type: "setup", sessionId: `VX${"0".repeat(31)}7`, accountSid, callSid, from: "+15005550199", to: "+15005550110", direction: "inbound", callType: "PSTN", callStatus: "RINGING" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await waitFor(1);
    expect(received[0]).toMatchObject({ type: "text", token: "Please say or enter your four-digit employee ID." });
    for (const digit of "1111") socket.send(JSON.stringify({ type: "dtmf", digit }));
    await waitFor(2);
    expect(received[1]).toMatchObject({ token: "I could not verify that ID. Please enter your four-digit employee ID on the keypad." });
    for (const digit of "2468") socket.send(JSON.stringify({ type: "dtmf", digit }));
    await waitFor(3);
    expect(received[2]).toMatchObject({ token: "Where did this happen?" });
    socket.close();

    const audit = await ownerPool.query<{ event_type: string }>("SELECT event_type FROM audit_log WHERE tenant_id = $1 ORDER BY seq", [DEMO_TENANT_ID]);
    expect(audit.rows.map((row) => row.event_type)).toEqual(["call_start", "consent", "auth_fail", "auth_ok"]);
  });

  it("rejects the caller's third call this hour with an unbilled <Reject>", async () => {
    expect(await twiml(voice(`CA${"0".repeat(31)}8`, "+15005550199"))).toContain("<ConversationRelay");
    expect(await twiml(voice(`CA${"0".repeat(31)}9`, "+15005550199"))).toBe(REJECT_TWIML);
  });

  it("logs no Account SID, call SID, caller number or employee ID", () => {
    const logs = lines.join("\n");
    for (const value of [accountSid, callSid, "5005550199", "2468", authToken]) expect(logs).not.toContain(value);
  });
});
