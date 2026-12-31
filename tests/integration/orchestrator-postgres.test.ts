// T-031 integration (M1 gate finding F-2): the call orchestrator running on the PostgreSQL adapters for
// calls, reports, transcripts, audit and idempotency, against the local PostgreSQL (decision 0003).
// Identity, LLM, ticketing, notifier and telephony stay deterministic fakes. Data is synthetic.
// Runs only when SENTINEL_TEST_DATABASE_URL is set.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdmissionControl } from "../../src/abuse/admission.js";
import { uuidIds } from "../../src/adapters/system/id.js";
import { ResponderNotifier } from "../../src/adapters/notifier/responder.js";
import type { AddressInfo } from "node:net";
import { createTicketReceiver, listen } from "../../scripts/dev/ticket-receiver.js";
import { WebhookTicketing } from "../../src/adapters/ticketing/webhook.js";
import { TicketRetryWorker } from "../../src/orchestrator/ticket-retry.js";
import { TICKET_PENDING_STALE_SECONDS } from "../../src/domain/ticket-retry.js";
import { PostgresTenantResolver } from "../../src/persistence/tenant-resolver.js";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { PostgresIdempotency } from "../../src/persistence/idempotency.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { PostgresCallRecords, PostgresReportStore, PostgresTranscriptStore } from "../../src/persistence/orchestrator-stores.js";
import { createRepositories, hashCallSid } from "../../src/persistence/repositories.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import { configA, configB, contextA, contextB, createHarness, extract } from "../orchestrator/harness.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_orchestrator";
const callSid = "CALLDEMO0001";

function urlFor(database: string, user?: string): string {
  const parsed = new URL(adminUrl ?? "postgresql://localhost/x");
  parsed.pathname = `/${database}`;
  if (user !== undefined) parsed.username = user;
  return parsed.toString();
}

const firstTurn = extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
const secondTurn = extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" });

describe.skipIf(adminUrl === undefined)("orchestrator on PostgreSQL adapters (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: urlFor(testDatabase), max: 2 });
    await runMigrations(ownerPool, join(process.cwd(), "db", "migrations"));
    for (const config of [configA, configB]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: urlFor(testDatabase, "sentinel_app"), max: 8 });
    database = new TenantDatabase(servicePool);
  });

  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  function postgresHarness(llm = [firstTurn, secondTurn]) {
    const h = createHarness({ llm });
    const repositories = createRepositories(database);
    const audit = new PostgresAuditStore(database, h.clock);
    const orchestrator = new CallOrchestrator({
      ...h.deps,
      calls: new PostgresCallRecords(repositories),
      reports: new PostgresReportStore(repositories),
      transcripts: new PostgresTranscriptStore(repositories),
      audit,
      idempotency: new PostgresIdempotency(database, h.clock),
    });
    return { h, repositories, audit, orchestrator };
  }

  it("runs a full call and stores the call, report, redacted transcript, audit chain and ticket key", async () => {
    const { h, repositories, audit, orchestrator } = postgresHarness();
    const events = new CallScript()
      .connected()
      .speech("yes")
      .dtmf("0427")
      .speech("It was at bay four, a forklift reversed without a spotter. Jane Doe saw it, call her on +15005550106")
      .speech("Nobody was hurt, no danger now, we assigned a spotter")
      .speech("yes")
      .build();
    const outcomes = [];
    for (const event of events) outcomes.push(await orchestrator.handle(contextA, configA, callSid, event));
    expect(outcomes.at(-1)).toEqual({ status: "handled", state: "Completed" });

    const stored = await h.deps.sessions.getCall(contextA, callSid);
    const callId = stored?.session.reportId ?? "";
    const call = await repositories.calls.get(contextA, callId);
    expect(call?.finalState).toBe("Completed");
    expect(call?.endedAt).toEqual(new Date("2027-01-02T10:00:00.000Z"));

    const report = await repositories.reports.get(contextA, callId);
    expect(report?.severityLevel).toBe("S4");
    expect(report?.slots.location).toBe("Bay 4 loading dock");

    const segments = await repositories.transcripts.list(contextA, callId);
    // Only collection turns are transcript segments; consent, ID and confirmation answers are interpreted deterministically.
    expect(segments.map((segment) => segment.seq)).toEqual([1, 2]);
    const text = segments.map((segment) => segment.text).join("\n");
    expect(text).toContain("[name] saw it");
    expect(text).not.toMatch(/Jane|5005550106/);

    expect(await audit.verify(contextA)).toEqual({ valid: true, records: 6 });
    const keys = await ownerPool.query<{ count: string }>("SELECT count(*) FROM idempotency_keys WHERE tenant_id = $1 AND scope = 'ticket_create'", [contextA.tenantId]);
    expect(keys.rows[0]?.count).toBe("1");
    expect(h.ticketing.created).toHaveLength(1);

    const raw = await ownerPool.query<{ call_sid_hash: string }>("SELECT call_sid_hash FROM calls WHERE tenant_id = $1", [contextA.tenantId]);
    expect(raw.rows.map((row) => row.call_sid_hash)).toEqual([hashCallSid(callSid)]);
  });

  it("audits a rejected call (T-037) in the PostgreSQL chain once, with no call ID and no caller data", async () => {
    const { h, audit } = postgresHarness([]);
    const admission = new AdmissionControl({ sessions: h.deps.sessions, audit, clock: h.deps.clock, logger: h.deps.logger, limits: { callerCallsPerHour: 1, maxConcurrentCalls: 3, maxCallSeconds: 300 } });
    const call = { callSid: "CALLREJECT0001", from: "+15005550197" };
    expect((await admission.admit(contextB, configB, { callSid: "CALLREJECT0000", from: call.from })).admitted).toBe(true);
    expect(await admission.admit(contextB, configB, call)).toEqual({ admitted: false, reason: "caller_rate_limited" });
    expect(await admission.admit(contextB, configB, call)).toEqual({ admitted: false, reason: "caller_rate_limited" });
    // F-05: another call from the same caller for the same reason within the hour adds no record.
    expect(await admission.admit(contextB, configB, { callSid: "CALLREJECT0002", from: call.from })).toEqual({ admitted: false, reason: "caller_rate_limited" });
    const rows = await ownerPool.query<{ call_id: string | null; payload: unknown }>("SELECT call_id, payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'call_rejected'", [contextB.tenantId]);
    expect(rows.rows).toEqual([{ call_id: null, payload: { reason_code: "caller_rate_limited" } }]);
    expect((await audit.verify(contextB)).valid).toBe(true);
  });

  it("stores the responder notice of a critical call in PostgreSQL once, visible only to its tenant (T-041)", async () => {
    const { h, repositories, audit } = postgresHarness([extract({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" })]);
    const notifier = new ResponderNotifier({
      store: repositories.notices,
      reports: { slots: async (context, id) => (await repositories.reports.get(context, id))?.slots, transcript: async () => [] },
      secrets: { resolve: () => Promise.reject(new Error("none")) },
      configFor: () => Promise.resolve(configA),
      clock: h.clock,
      logger: h.deps.logger,
    });
    const orchestrator = new CallOrchestrator({
      ...h.deps,
      calls: new PostgresCallRecords(repositories),
      reports: new PostgresReportStore(repositories),
      transcripts: new PostgresTranscriptStore(repositories),
      audit,
      idempotency: new PostgresIdempotency(database, h.clock),
      notifier,
      // Fresh IDs: the harness ID sequence restarts per harness and would repeat an earlier test's call ID.
      ids: uuidIds,
    });
    for (const event of new CallScript("tok_CALL0000000000000003").connected().dtmf("1").dtmf("0427").speech("chemical leak at the tank farm").build()) {
      await orchestrator.handle(contextA, configA, "CALLDEMO0003", event);
    }
    const notices = await repositories.notices.list(contextA);
    const critical = notices.filter((notice) => notice.reasonCode === "critical_incident");
    expect(critical).toHaveLength(1);
    expect(critical[0]).toMatchObject({ severityLevel: "S1", deliveryStatus: "not_configured" });
    const first = critical[0];
    if (first === undefined) throw new Error("no notice");
    expect(await repositories.notices.insert(contextA, { ...first, noticeId: "00000000-0000-4000-8000-0000000000cc" })).toBe(false);
    expect(await repositories.notices.list(contextB)).toEqual([]);
  });

  it("delivers a ticket that timed out during the call through the retry worker, once (T-042)", async () => {
    const receiver = createTicketReceiver("synthetic-ticket-key-0123456789", process.cwd());
    const server = await listen(receiver, 0);
    const ticketUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/tickets`;
    try {
      const { h, repositories, audit } = postgresHarness();
      let timeOutNext = true;
      const ticketing = new WebhookTicketing({
        secrets: { resolve: (_context, reference) => Promise.resolve(reference === configA.ticketing.endpoint_ref ? ticketUrl : "synthetic-ticket-key-0123456789") },
        ticketingFor: () => Promise.resolve(configA.ticketing),
        fetch: (input, init) => {
          if (timeOutNext) {
            timeOutNext = false;
            return Promise.reject(new DOMException("timed out", "TimeoutError"));
          }
          return fetch(input, init);
        },
      });
      const idempotency = new PostgresIdempotency(database, h.clock);
      const orchestrator = new CallOrchestrator({
        ...h.deps,
        calls: new PostgresCallRecords(repositories),
        reports: new PostgresReportStore(repositories),
        transcripts: new PostgresTranscriptStore(repositories),
        audit,
        idempotency,
        ticketing,
        tickets: repositories.tickets,
        ids: uuidIds,
      });
      const events = new CallScript("tok_CALL0000000000000004")
        .connected()
        .speech("yes")
        .dtmf("0427")
        .speech("It was at bay four, a forklift reversed without a spotter")
        .speech("Nobody was hurt, no danger now, we assigned a spotter")
        .speech("yes")
        .build();
      const outcomes = [];
      for (const event of events) outcomes.push(await orchestrator.handle(contextA, configA, "CALLDEMO0004", event));
      expect(outcomes.at(-1)).toEqual({ status: "handled", state: "Completed" });
      expect(receiver.tickets.size).toBe(0);
      const retrying = await ownerPool.query<{ status: string; attempts: number }>("SELECT status, attempts FROM tickets WHERE tenant_id = $1", [contextA.tenantId]);
      expect(retrying.rows).toEqual([{ status: "retrying", attempts: 1 }]);

      const resolver = new PostgresTenantResolver(database);
      const worker = new TicketRetryWorker({
        tenants: () => resolver.listTenants(uuidIds.newId()),
        tickets: repositories.tickets,
        ticketing,
        idempotency,
        audit,
        notifier: h.notifier,
        clock: h.clock,
        logger: h.deps.logger,
      });
      expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 0 });
      h.clock.advance(30_000);
      // Two workers at once: the claim with SKIP LOCKED hands the ticket to only one of them.
      const results = await Promise.all([worker.runOnce(), worker.runOnce()]);
      expect(results.reduce((sum, result) => sum + result.acked, 0)).toBe(1);
      expect(receiver.tickets.size).toBe(1);
      const acked = await ownerPool.query<{ status: string; attempts: number; reference: string; next_attempt_at: Date | null }>(
        "SELECT status, attempts, reference, next_attempt_at FROM tickets WHERE tenant_id = $1",
        [contextA.tenantId],
      );
      expect(acked.rows).toEqual([{ status: "acked", attempts: 2, reference: "SV-0001", next_attempt_at: null }]);
      const attempts = await ownerPool.query<{ outcome: string }>("SELECT outcome FROM ticket_attempts WHERE tenant_id = $1 ORDER BY attempt", [contextA.tenantId]);
      expect(attempts.rows.map((row) => row.outcome)).toEqual(["timeout", "acked"]);
      expect((await audit.verify(contextA)).valid).toBe(true);
      // Tenant B sees none of tenant A's tickets.
      expect(await repositories.tickets.claimDue(contextB, new Date("2100-01-01T00:00:00Z"), 10, 60)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  const F21_KEY = "f21".padEnd(64, "0");
  it("claims a pending ticket that was never sent once it is stale, once per lease, only for its tenant (F-21)", async () => {
    const repositories = createRepositories(database);
    const storedAt = new Date("2027-01-02T10:00:00.000Z");
    const later = (seconds: number) => new Date(storedAt.getTime() + seconds * 1000);
    // Parent rows for the ticket: a call (synthetic call-SID hash) and its report.
    const callId = randomUUID();
    const reportId = randomUUID();
    await ownerPool.query("INSERT INTO calls (tenant_id, call_id, call_sid_hash, correlation_id, started_at) VALUES ($1, $2, $3, $4, $5)", [
      contextA.tenantId,
      callId,
      "f21".padEnd(64, "a"),
      randomUUID(),
      storedAt,
    ]);
    await ownerPool.query("INSERT INTO reports (tenant_id, report_id, call_id, version, slots, created_at, updated_at) VALUES ($1, $2, $3, 1, '{}', $4, $4)", [
      contextA.tenantId,
      reportId,
      callId,
      storedAt,
    ]);
    await repositories.tickets.begin(contextA, { reportId, idempotencyKey: F21_KEY, payload: { kind: "test" }, at: storedAt });
    const claim = (at: Date) => repositories.tickets.claimDue(contextA, at, 10, 120);
    const keys = (rows: readonly { idempotencyKey: string }[]) => rows.map((row) => row.idempotencyKey).filter((key) => key === F21_KEY);
    expect(keys(await claim(later(TICKET_PENDING_STALE_SECONDS - 1)))).toEqual([]);
    expect(keys(await claim(later(TICKET_PENDING_STALE_SECONDS)))).toEqual([F21_KEY]);
    // Leased for 120 s: not handed to another worker in the meantime.
    expect(keys(await claim(later(TICKET_PENDING_STALE_SECONDS + 60)))).toEqual([]);
    expect(keys(await claim(later(TICKET_PENDING_STALE_SECONDS + 120)))).toEqual([F21_KEY]);
    expect(await repositories.tickets.claimDue(contextB, later(100_000), 10, 120)).toEqual([]);
    // An acknowledged ticket is never claimed again.
    await repositories.tickets.recordAttempt(contextA, { idempotencyKey: F21_KEY, attempt: 1, outcome: "acked", at: later(300), reference: "SV-F21" });
    expect(keys(await claim(later(100_000)))).toEqual([]);
  });
  it("keeps the call ID when the first event is retried, and hides the call from another tenant", async () => {
    const { repositories, orchestrator } = postgresHarness([]);
    const [connected] = new CallScript("tok_CALL0000000000000002").connected().build();
    if (connected === undefined) throw new Error("script has no events");
    const first = await repositories.calls.startOrGet(contextA, { callId: "00000000-0000-4000-8000-0000000000aa", callSid: "CALLDEMO0002", startedAt: new Date(0) });
    const outcome = await orchestrator.handle(contextA, configA, "CALLDEMO0002", connected);
    expect(outcome).toEqual({ status: "handled", state: "ConsentPending" });
    const again = await repositories.calls.startOrGet(contextA, { callId: "00000000-0000-4000-8000-0000000000bb", callSid: "CALLDEMO0002", startedAt: new Date(0) });
    expect(again).toBe(first);
    expect(await repositories.calls.get(contextB, first)).toBeUndefined();
  });
});
