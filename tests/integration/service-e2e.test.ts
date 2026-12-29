// R-08: one offline end-to-end call through the composed service (buildService), against the local
// PostgreSQL (decision 0003). A signed POST /twiml, then a signed Conversation Relay WebSocket carrying
// consent, a keypad employee ID, two spoken report turns and the confirmation. The LLM is a local fake of the
// OpenAI-compatible Responses API, the ticket system is a local webhook receiver, and the result is read back
// through the admin API the dashboard uses. Nothing leaves 127.0.0.1; all values are synthetic.
// SIMULATED call: no Twilio service is involved. Runs only when SENTINEL_TEST_DATABASE_URL is set.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import pg from "pg";
import twilio from "twilio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ticketSignature } from "../../src/adapters/ticketing/webhook.js";
import { hashSessionId, newSessionSecrets, SESSION_ABSOLUTE_MS } from "../../src/admin/session.js";
import { AdminClient } from "../../src/admin/web/api.js";
import { loadConfig } from "../../src/config/index.js";
import { PostgresAdminStore } from "../../src/persistence/admin.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { DEMO_SECRET_PREFIX, DEMO_TENANT_ID, DEMO_TENANT_REF, buildDemoTenant, seedDemoTenant } from "../../src/server/demo-tenant.js";
import { buildService, type Service } from "../../src/server/service.js";
import { issueTenantContext } from "../../src/tenancy/context.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const accountSid = `AC${"0".repeat(31)}6`;
const callSid = `CA${"0".repeat(31)}6`;
const authToken = "synthetic-auth-token-e2e";
const ticketKey = "synthetic-ticket-signing-key";
const host = "voice.example.test";
const ticketReference = "SV-E2E-0001";

function urlFor(database: string, user?: string): string {
  const parsed = new URL(adminUrl ?? "postgresql://localhost/x");
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

/** A Responses API reply with one function call (shape as in tests/adapters/openai.test.ts, INT-20). */
function toolReply(tool: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    id: `resp_${randomUUID()}`,
    object: "response",
    status: "completed",
    error: null,
    output: [{ type: "function_call", id: "fc_0", call_id: "call_0", name: tool, arguments: JSON.stringify(args), status: "completed" }],
  });
}

function e2eSuite(name: string, testDatabase: string, hosting: Record<string, string>): void {
describe.skipIf(adminUrl === undefined)(`composed service, one simulated call end to end, ${name} (integration)`, () => {
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let service: Service | undefined;
  let port = 0;
  let adminBase = "";
  const llmServer = createServer();
  const ticketServer = createServer();
  const llmReplies = [
    toolReply("extract_incident_fields", { location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" }),
    toolReply("extract_incident_fields", { people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" }),
  ];
  const llmRequests: { path: string; authorization: string | undefined }[] = [];
  const tickets: { headers: IncomingMessage["headers"]; body: string }[] = [];
  const lines: string[] = [];
  const previousAnalytics = process.env["TAC_ANALYTICS_DISABLED"];

  beforeAll(async () => {
    process.env["TAC_ANALYTICS_DISABLED"] = "true";
    llmServer.on("request", (request, response) => {
      void readBody(request).then(() => {
        llmRequests.push({ path: request.url ?? "", authorization: request.headers.authorization });
        const reply = llmReplies.shift();
        response.writeHead(reply === undefined ? 500 : 200, { "content-type": "application/json" });
        response.end(reply ?? "{}");
      });
    });
    ticketServer.on("request", (request, response) => {
      void readBody(request).then((body) => {
        tickets.push({ headers: request.headers, body });
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ reference: ticketReference }));
      });
    });
    const llmPort = await listen(llmServer);
    const ticketPort = await listen(ticketServer);

    const environment: Record<string, string> = {
      SENTINEL_DEMO_ACCOUNT_SID: accountSid,
      SENTINEL_DEMO_PHONE_NUMBER: "+15005550120",
      SENTINEL_DEMO_ON_CALL_NUMBER: "+15005550121",
      SENTINEL_DEMO_EMPLOYEE_ID: "1357",
      SENTINEL_DEMO_LLM_MODEL: "openai/gpt-4o-mini",
      SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY: "synthetic-employee-id-key-e2e",
      SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN: authToken,
      SENTINEL_SECRET_DEMO_TWILIO_API_KEY: "synthetic-api-key",
      SENTINEL_SECRET_DEMO_TWILIO_API_SECRET: "synthetic-api-secret",
      SENTINEL_SECRET_DEMO_LLM: "synthetic-llm-key",
      SENTINEL_SECRET_DEMO_TICKET_URL: `http://127.0.0.1:${String(ticketPort)}/tickets`,
      SENTINEL_SECRET_DEMO_NOTICE_URL: `http://127.0.0.1:${String(ticketPort)}/notices`,
      SENTINEL_SECRET_DEMO_TICKET_KEY: ticketKey,
      SENTINEL_PUBLIC_BASE_URL: `https://${host}`,
      TAC_ANALYTICS_DISABLED: "true",
      SENTINEL_TENANT_SECRET_PREFIXES: `${DEMO_TENANT_ID}=${DEMO_SECRET_PREFIX}`,
      ...hosting,
    };
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: urlFor(testDatabase), max: 2 });
    await seedDemoTenant(ownerPool, join(process.cwd(), "db", "migrations"), buildDemoTenant(environment));
    appPool = new pg.Pool({ connectionString: urlFor(testDatabase, "sentinel_app"), max: 2 });
    // Port 0 (any free port) is for tests only; the config itself requires 1 to 65535.
    const config = { ...loadConfig({ ...environment, DATABASE_URL: urlFor(testDatabase, "sentinel_app") }), host: "127.0.0.1", port: 0, adminPort: 0 };
    service = buildService(config, {
      rootDirectory: process.cwd(),
      environment,
      logSink: (line) => lines.push(line),
      llmBaseUrl: new URL(`http://127.0.0.1:${String(llmPort)}/v1`),
    });
    port = await service.start();
    const adminAddress = service.admin.app.server.address();
    if (port === 0 || typeof adminAddress !== "object" || adminAddress === null) throw new Error("no port bound");
    adminBase = `http://127.0.0.1:${String(adminAddress.port)}`;
  });

  afterAll(async () => {
    await service?.stop();
    await appPool.end();
    await ownerPool.end();
    await new Promise((resolve) => llmServer.close(resolve));
    await new Promise((resolve) => ticketServer.close(resolve));
    if (previousAnalytics === undefined) delete process.env["TAC_ANALYTICS_DISABLED"];
    else process.env["TAC_ANALYTICS_DISABLED"] = previousAnalytics;
  });

  it("takes a near-miss report from TwiML to a delivered ticket that the dashboard API shows", async () => {
    // 1. Twilio asks for TwiML (signed).
    const params = { AccountSid: accountSid, CallSid: callSid, From: "+15005550199", To: "+15005550120", CallStatus: "ringing", Direction: "inbound", ApiVersion: "2010-04-01" };
    const twimlResponse = await fetch(`http://127.0.0.1:${String(port)}/twiml`, {
      method: "POST",
      headers: {
        "x-forwarded-host": host,
        "x-forwarded-proto": "https",
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(authToken, `https://${host}/twiml`, params),
      },
      body: new URLSearchParams(params),
    });
    const twiml = await twimlResponse.text();
    expect(twiml).toContain("<ConversationRelay");
    expect(twiml).toContain(`url="wss://${host}/ws?accountSid=${accountSid}"`);

    // 2. Conversation Relay opens the signed WebSocket and runs the call.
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
        if (Date.now() - started > 10_000) throw new Error(`timed out with ${JSON.stringify(received)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const say = (text: string) => socket.send(JSON.stringify({ type: "prompt", voicePrompt: text, lang: "en-US", last: true }));

    socket.send(JSON.stringify({ type: "setup", sessionId: `VX${"0".repeat(31)}6`, accountSid, callSid, from: "+15005550199", to: "+15005550120", direction: "inbound", callType: "PSTN", callStatus: "RINGING" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.send(JSON.stringify({ type: "dtmf", digit: "1" })); // consent
    await waitFor(1);
    expect(received[0]).toMatchObject({ type: "text", token: "Please say or enter your four-digit employee ID." });
    for (const digit of "1357") socket.send(JSON.stringify({ type: "dtmf", digit }));
    await waitFor(2);
    expect(received[1]).toMatchObject({ token: "Where did this happen?" });

    say("It was at bay four, a forklift reversed without a spotter");
    await waitFor(3);
    say("Nobody was hurt, no danger now, we assigned a spotter");
    await waitFor(4);
    const readBack = String(received[3]?.["token"]);
    expect(readBack).toContain("Location: Bay 4 loading dock.");
    expect(readBack).toContain("What happened: forklift reversing without spotter.");

    say("yes");
    await waitFor(6);
    expect(received[4]).toMatchObject({ type: "text", token: `Your report has been recorded. Your reference is ${ticketReference.split("").join(" ")}. Thank you.` });
    expect(received[5]).toEqual({ type: "end" });
    socket.close();

    // 3. The model was asked twice, at the local fake only, with the tenant's key.
    expect(llmRequests).toHaveLength(2);
    for (const request of llmRequests) {
      expect(request.path).toBe("/v1/responses");
      expect(request.authorization).toBe("Bearer synthetic-llm-key");
    }

    // 4. Exactly one ticket, signed, with an idempotency key, and the severity from the rules engine.
    expect(tickets).toHaveLength(1);
    const ticket = tickets[0];
    if (ticket === undefined) throw new Error("no ticket");
    expect(ticket.headers["x-sentinel-signature"]).toBe(ticketSignature(ticketKey, ticket.body));
    const payload = JSON.parse(ticket.body) as { idempotency_key: string; severity: { level: string }; incident: Record<string, unknown> };
    expect(ticket.headers["idempotency-key"]).toBe(payload.idempotency_key);
    expect(payload.severity.level).toMatch(/^S[1-5]$/);
    expect(JSON.stringify(payload)).not.toContain("1357");

    // 5. The audit chain records the call in order.
    const audit = await ownerPool.query<{ event_type: string }>("SELECT event_type FROM audit_log WHERE tenant_id = $1 ORDER BY seq", [DEMO_TENANT_ID]);
    const events = audit.rows.map((row) => row.event_type);
    expect(events.slice(0, 3)).toEqual(["call_start", "consent", "auth_ok"]);
    expect(events).toContain("report_finalized");

    // 6. A compliance officer sees the ticket and a valid chain through the admin API the dashboard uses.
    const context = issueTenantContext({ tenantId: DEMO_TENANT_ID, tenantRef: DEMO_TENANT_REF, region: "US", correlationId: randomUUID() });
    const store = new PostgresAdminStore(new TenantDatabase(appPool));
    const now = new Date();
    const userRef = await store.signIn(context, { subjectHash: createHash("sha256").update(randomUUID()).digest("hex"), newUserRef: "tok_E2EOFFICER000000001", at: now });
    await new TenantDatabase(appPool).withTenant(context, async (client) => {
      await client.query("INSERT INTO admin_user_roles (tenant_id, user_ref, role) VALUES ($1, $2, 'compliance_officer')", [DEMO_TENANT_ID, userRef]);
    });
    const { sessionId, csrfToken } = newSessionSecrets();
    await store.createSession(context, { sessionHash: hashSessionId(sessionId), userRef, csrfToken, createdAt: now, expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS) });
    const officer = new AdminClient({ base: `${adminBase}/admin/api/v1`, headers: { cookie: `sv_session=${sessionId}` } });
    const list = await officer.tickets();
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ reference: ticketReference, status: "acked", escalated: false });
    expect((await officer.verify()).valid).toBe(true);
  });

  it("logs no Account SID, call SID, caller number, employee ID or key", () => {
    const logs = lines.join("\n");
    for (const value of [accountSid, callSid, "5005550199", "1357", authToken, ticketKey, "synthetic-llm-key"]) expect(logs).not.toContain(value);
  });
  it.runIf(hosting["SENTINEL_JOBS"] === "cron")("keeps the call in the shared PostgreSQL store and runs the jobs only with the bearer token", async () => {
    const stored = await ownerPool.query<{ n: number }>("SELECT count(*)::int AS n FROM session_calls WHERE tenant_id = $1", [DEMO_TENANT_ID]);
    expect(stored.rows[0]?.n).toBe(1);
    const jobs = (authorization?: string) =>
      fetch(`http://127.0.0.1:${String(port)}/jobs/run`, { headers: authorization === undefined ? {} : { authorization } });
    expect((await jobs()).status).toBe(401);
    expect((await jobs("Bearer wrong-secret-0000000000")).status).toBe(401);
    const run = await jobs(`Bearer ${cronSecret}`);
    expect(run.status).toBe(200);
    expect(await run.json()).toEqual({ ok: ["ticket_retry", "retention", "session_purge"], failed: [] });
  });

  it.runIf(hosting["SENTINEL_JOBS"] !== "cron")("has no jobs route when the jobs run as timers", async () => {
    expect((await fetch(`http://127.0.0.1:${String(port)}/jobs/run`, { headers: { authorization: `Bearer ${cronSecret}` } })).status).toBe(404);
  });
});
}

const cronSecret = "synthetic-cron-secret-e2e-000001";
e2eSuite("one process", "sentinelvoice_test_service_e2e", {});
e2eSuite("Vercel shape: PostgreSQL sessions, scheduled jobs", "sentinelvoice_test_service_e2e_pg", {
  SENTINEL_SESSION_STORE: "postgres",
  SENTINEL_JOBS: "cron",
  CRON_SECRET: cronSecret,
});