// T-050 acceptance on a real local PostgreSQL: the admin API (src/admin/server.ts) through Fastify inject.
// "Unauthorized and cross-tenant calls denied": every contract operation is tried without a session, with an
// expired one, without the CSRF header, with every single role, and against another tenant's resources.
// Allowed answers are validated against contracts/openapi/admin.json. Runs only when SENTINEL_TEST_DATABASE_URL
// points at the local owner connection; default `npm test` skips it. Data is synthetic.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { createAdminApp, ADMIN_PREFIX } from "../../src/admin/server.js";
import { hashSessionId, newSessionSecrets, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from "../../src/admin/session.js";
import { exportRequest } from "../../src/admin/web/render.js";
import { roles, type Role } from "../../src/domain/rbac.js";
import { createLogger } from "../../src/observability/log.js";
import { PostgresAdminStore } from "../../src/persistence/admin.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { createRepositories } from "../../src/persistence/repositories.js";
import { PostgresRetention, RetentionService } from "../../src/persistence/retention.js";
import { PostgresSegmentLedger } from "../../src/persistence/seal.js";
import type { ResolvedTenant } from "../../src/ports/tenant-resolver.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_admin";
const migrations = join(process.cwd(), "db", "migrations");
function withDatabase(url: string, database: string, user?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}

// ---- Contract ----
function read(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(process.cwd(), path), "utf8")) as Record<string, unknown>;
}
interface Operation {
  "x-action"?: string;
  "x-roles"?: string[];
  responses: Record<string, unknown>;
}
const contract = read("contracts/openapi/admin.json") as { paths: Record<string, Record<string, Operation>> };
const contractBase = "https://github.com/vamegah/sentinel-voice/contracts/openapi/admin.json";
const ajv = new Ajv2020({ strict: true, allErrors: true });
for (const keyword of ["components", "openapi", "info", "servers", "security", "paths"]) ajv.addKeyword(keyword);
ajv.addSchema(read("contracts/schemas/audit-event.schema.json"));
ajv.addSchema({ $id: contractBase, ...contract });
function conforms(schemaName: string, body: unknown): boolean {
  const validate = ajv.getSchema(`${contractBase}#/components/schemas/${schemaName}`);
  if (validate === undefined) throw new Error(`no schema ${schemaName}`);
  const ok = validate(body);
  if (!ok) throw new Error(`${schemaName}: ${JSON.stringify(validate.errors)}`);
  return true;
}
const operations = Object.entries(contract.paths).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([method]) => ["get", "post", "put", "patch"].includes(method))
    .map(([method, operation]) => ({ path, method: method.toUpperCase() as "GET" | "POST" | "PUT" | "PATCH", operation })),
).filter((entry) => entry.operation["x-action"] !== "sign_in"); // Sign-in routes: tests/integration/sso.test.ts

// ---- Fixtures ----
const configA = parseTenantConfig(demoTenantConfig());
const configB = parseTenantConfig(demoTenantConfigB());
const correlationId = "7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a";
const contextA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const contextB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });
let tokenCounter = 0;
const newToken = () => `tok_ADMINTEST${String(++tokenCounter).padStart(10, "0")}`;

describe.skipIf(adminUrl === undefined)("admin API on PostgreSQL (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;
  let store: PostgresAdminStore;
  let audit: PostgresAuditStore;
  let app: FastifyInstance;
  const clock = new FakeClock(new Date());
  const changed: ResolvedTenant[] = [];

  interface Signed {
    readonly cookie: string;
    readonly csrf: string;
    readonly userRef: string;
    readonly sessionHash: string;
  }
  async function signIn(context: TenantContext, userRoles: readonly Role[]): Promise<Signed> {
    const userRef = await store.signIn(context, { subjectHash: createHash("sha256").update(randomUUID()).digest("hex"), newUserRef: newToken(), at: clock.now() });
    await database.withTenant(context, async (client) => {
      for (const role of userRoles) await client.query("INSERT INTO admin_user_roles (tenant_id, user_ref, role) VALUES ($1, $2, $3)", [context.tenantId, userRef, role]);
    });
    const { sessionId, csrfToken } = newSessionSecrets();
    const sessionHash = hashSessionId(sessionId);
    await store.createSession(context, { sessionHash, userRef, csrfToken, createdAt: clock.now(), expiresAt: new Date(clock.now().getTime() + SESSION_ABSOLUTE_MS) });
    return { cookie: `sv_session=${sessionId}`, csrf: csrfToken, userRef, sessionHash };
  }

  async function call(method: string, path: string, who?: Signed, options: { body?: unknown; csrf?: boolean; headers?: Record<string, string> } = {}) {
    const response = await app.inject({
      method: method as "GET",
      url: `${ADMIN_PREFIX}${path}`,
      headers: {
        ...(who === undefined ? {} : { cookie: who.cookie }),
        ...(who !== undefined && options.csrf !== false && method !== "GET" ? { "x-csrf-token": who.csrf } : {}),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { payload: JSON.stringify(options.body) }),
    });
    return { status: response.statusCode, headers: response.headers, body: response.body.length > 0 ? (JSON.parse(response.body) as Record<string, unknown>) : undefined, raw: response.body };
  }

  interface Report {
    readonly reportId: string;
    readonly key: string;
  }
  async function seedTicket(context: TenantContext, options: { escalated?: boolean; notice?: boolean; level?: "S1" | "S2" | "S3" | "S4"; at?: Date } = {}): Promise<Report> {
    const repositories = createRepositories(database);
    const at = options.at ?? clock.now();
    const callId = randomUUID();
    const reportId = randomUUID();
    const key = createHash("sha256").update(reportId).digest("hex");
    await repositories.calls.create(context, { callId, callSid: `CALL-${callId}`, startedAt: at });
    await repositories.reports.save(context, { reportId, callId, version: 1, slots: { location: "Bay 4" }, severityLevel: options.level ?? "S3", matrixVersion: "1.0.0", reviewFlag: false }, at);
    const payload = {
      schema_version: "1.0.0",
      idempotency_key: key,
      report_id: reportId,
      report_version: 1,
      correlation_id: correlationId,
      created_at: at.toISOString(),
      reporter_token: "tok_SYNTHREPORTER000001",
      severity: { level: options.level ?? "S3", matrix_version: "1.0.0", review_flag: false },
      escalated: options.escalated ?? false,
      incident: { location: "Bay 4", hazard_type: "spill", immediate_risk: "no" },
    };
    await repositories.tickets.begin(context, { reportId, idempotencyKey: key, payload, at });
    await repositories.tickets.recordAttempt(context, { idempotencyKey: key, attempt: 1, outcome: "acked", at, reference: "SV-0001" });
    if (options.notice === true) {
      await repositories.notices.insert(context, { noticeId: randomUUID(), reportId, correlationId, reasonCode: "critical_incident", severityLevel: options.level ?? "S1", deliveryStatus: "recorded", createdAt: at });
    }
    await audit.append(context, { callId: reportId, eventType: "report_finalized", eventKey: "final", actor: "system", payload: { version: 1 } });
    return { reportId, key };
  }

  let officerA: Signed;
  let responderA: Signed;
  let adminA: Signed;
  let officerB: Signed;
  let adminB: Signed;
  let plainA: Report;
  let escalatedA: Report;
  let reportB: Report;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, migrations);
    for (const config of [configA, configB]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 4 });
    database = new TenantDatabase(servicePool);
    store = new PostgresAdminStore(database);
    audit = new PostgresAuditStore(database, clock);
    const logger = createLogger({ level: "error", clock, sink: () => undefined });
    const ids = new SequentialIds("7e000000-0000-4000-8000");
    app = createAdminApp({
      store,
      audit,
      segments: new PostgresSegmentLedger(database),
      retention: new RetentionService({ store: new PostgresRetention(database), audit, ids, logger }),
      clock,
      ids,
      logger,
      onConfigChanged: (tenant) => changed.push(tenant),
    });
    await app.ready();
    officerA = await signIn(contextA, ["compliance_officer"]);
    responderA = await signIn(contextA, ["on_call_responder"]);
    adminA = await signIn(contextA, ["tenant_admin"]);
    officerB = await signIn(contextB, ["compliance_officer"]);
    adminB = await signIn(contextB, ["tenant_admin"]);
    plainA = await seedTicket(contextA, { level: "S3", at: new Date(clock.now().getTime() - 60_000) });
    escalatedA = await seedTicket(contextA, { escalated: true, notice: true, level: "S1" });
    reportB = await seedTicket(contextB, { level: "S2" });
  });
  afterAll(async () => {
    await app.close();
    await servicePool.end();
    await ownerPool.end();
  });

  const concrete = (path: string) => path.replace("{reportId}", plainA.reportId).replace("{userRef}", "tok_NOSUCHUSER000000001");

  it("registers exactly the contract's operations", () => {
    for (const { path, method } of operations) expect(app.hasRoute({ method, url: `${ADMIN_PREFIX}${path.replace(/\{(\w+)\}/g, ":$1")}` }), `${method} ${path}`).toBe(true);
  });

  it("answers 401 on every operation without a session, with an unknown session and with a malformed cookie", async () => {
    for (const { path, method } of operations) {
      for (const cookie of [undefined, `sv_session=${"A".repeat(43)}`, "sv_session=short"]) {
        const result = await call(method, concrete(path), undefined, cookie === undefined ? {} : { headers: { cookie } });
        expect(result.status, `${method} ${path}`).toBe(401);
        expect(result.headers["content-type"]).toContain("application/problem+json");
        expect(conforms("Problem", result.body)).toBe(true);
      }
    }
  });

  it("ends a session after 30 idle minutes and after 8 hours, and deletes it", async () => {
    const idle = await signIn(contextA, ["compliance_officer"]);
    clock.advance(SESSION_IDLE_MS);
    expect((await call("GET", "/session", idle)).status).toBe(401);
    const rows = await database.withTenant(contextA, (client) => client.query("SELECT 1 FROM admin_sessions WHERE session_hash = $1", [idle.sessionHash]));
    expect(rows.rowCount).toBe(0);
    // Officer A stays active through the test, so refresh the others too after the jump.
    for (const who of [officerA, responderA, adminA, officerB, adminB]) await store.touchSession(who === officerB || who === adminB ? contextB : contextA, who.sessionHash, clock.now());
    const old = await signIn(contextA, ["compliance_officer"]);
    await database.withTenant(contextA, (client) => client.query("UPDATE admin_sessions SET expires_at = $2 WHERE session_hash = $1", [old.sessionHash, new Date(clock.now().getTime() - 1)]));
    expect((await call("GET", "/session", old)).status).toBe(401);
  });

  it("refuses every state change without the right CSRF token, before checking the role", async () => {
    for (const { path, method } of operations.filter((entry) => entry.method !== "GET")) {
      expect((await call(method, concrete(path), adminA, { csrf: false, body: {} })).status, `${method} ${path}`).toBe(403);
      expect((await call(method, concrete(path), adminA, { csrf: false, body: {}, headers: { "x-csrf-token": "x".repeat(43) } })).status, `${method} ${path}`).toBe(403);
    }
  });

  it("lets each role call exactly the operations the contract lists for it", async () => {
    const byRole = new Map<Role, Signed>();
    for (const role of roles) byRole.set(role, await signIn(contextA, [role]));
    const noRoles = await signIn(contextA, []);
    for (const { path, method, operation } of operations.filter((entry) => !entry.path.startsWith("/session/logout"))) {
      for (const [role, who] of [...byRole.entries(), ["(none)", noRoles] as const]) {
        // Bodies that fail validation, so allowed changes stop at 400 without changing anything.
        const result = await call(method, concrete(path), who, method === "GET" ? {} : { body: { not_a_field: true } });
        const allowed = operation["x-action"] === "session" || (operation["x-roles"] ?? []).includes(role);
        if (allowed) expect(result.status, `${role} ${method} ${path}`).not.toBe(403);
        else expect(result.status, `${role} ${method} ${path}`).toBe(403);
      }
    }
  });

  it("returns the session with the caller's tenant and roles", async () => {
    const result = await call("GET", "/session", officerA);
    expect(result.status).toBe(200);
    expect(conforms("Session", result.body)).toBe(true);
    expect(result.body).toMatchObject({ user_ref: officerA.userRef, tenant_ref: configA.tenant_ref, roles: ["compliance_officer"], csrf_token: officerA.csrf });
  });

  it("lists only the caller's tenant's tickets, newest first, with paging", async () => {
    const all = await call("GET", "/tickets", officerA);
    expect(all.status).toBe(200);
    expect(conforms("TicketPage", all.body)).toBe(true);
    const ids = (all.body?.["items"] as { report_id: string }[]).map((item) => item.report_id);
    expect(ids).toEqual([escalatedA.reportId, plainA.reportId]);
    expect(ids).not.toContain(reportB.reportId);
    const first = await call("GET", "/tickets?limit=1", officerA);
    expect((first.body?.["items"] as unknown[]).length).toBe(1);
    const second = await call("GET", `/tickets?limit=1&cursor=${String(first.body?.["next_cursor"])}`, officerA);
    expect((second.body?.["items"] as { report_id: string }[])[0]?.report_id).toBe(plainA.reportId);
    expect(second.body?.["next_cursor"]).toBeUndefined();
    expect((await call("GET", "/tickets?severity=S1", officerA)).body?.["items"]).toHaveLength(1);
    expect((await call("GET", "/tickets?limit=500", officerA)).status).toBe(400);
    expect((await call("GET", "/tickets?cursor=bad!", officerA)).status).toBe(400);
  });

  it("shows a ticket with its incident and attempts, and answers 404 for another tenant's report", async () => {
    const detail = await call("GET", `/tickets/${plainA.reportId}`, officerA);
    expect(detail.status).toBe(200);
    expect(conforms("TicketDetail", detail.body)).toBe(true);
    expect(detail.body).toMatchObject({ reporter_token: "tok_SYNTHREPORTER000001", incident: { location: "Bay 4" }, attempts: [{ attempt: 1, outcome: "acked" }] });
    expect((await call("GET", `/tickets/${reportB.reportId}`, officerA)).status).toBe(404);
    expect((await call("GET", `/tickets/${plainA.reportId}`, officerB)).status).toBe(404);
    const bad = await call("GET", "/tickets/not-a-uuid<script>", officerA);
    expect(bad.status).toBe(400);
    expect(bad.raw).not.toContain("<script>");
  });

  it("lets a responder see escalated reports only", async () => {
    const list = await call("GET", "/tickets", responderA);
    expect((list.body?.["items"] as { report_id: string }[]).map((item) => item.report_id)).toEqual([escalatedA.reportId]);
    expect((await call("GET", `/tickets/${escalatedA.reportId}`, responderA)).status).toBe(200);
    expect((await call("GET", `/tickets/${plainA.reportId}`, responderA)).status).toBe(404);
    const notices = await call("GET", "/notices", responderA);
    expect(conforms("NoticePage", notices.body)).toBe(true);
    expect((notices.body?.["items"] as { report_id: string }[]).map((item) => item.report_id)).toEqual([escalatedA.reportId]);
  });

  it("lists and verifies only the caller's tenant's audit chain", async () => {
    const list = await call("GET", "/audit", officerA);
    expect(list.status).toBe(200);
    expect(conforms("AuditPage", list.body)).toBe(true);
    const tenants = new Set((list.body?.["items"] as { tenant_id: string }[]).map((item) => item.tenant_id));
    expect([...tenants]).toEqual([configA.tenant_id]);
    const one = await call("GET", `/audit?reportId=${plainA.reportId}`, officerA);
    expect((one.body?.["items"] as unknown[]).length).toBe(1);
    const verification = await call("GET", "/audit/verification", adminA);
    expect(conforms("AuditVerification", verification.body)).toBe(true);
    expect(verification.body).toMatchObject({ valid: true, sealed_segments: 0, lock_verified_segments: 0 });
    // Threat-model F-06: with no sealed segment, every record is unsealed, and the response says so.
    expect(verification.body?.["unsealed_records"]).toBe(verification.body?.["records"]);
    expect(conforms("AuditVerification", { valid: false, broken_at_seq: 4, reason: "sealed_record_missing", sealed_segments: 1, lock_verified_segments: 0 })).toBe(true);
    expect(() => conforms("AuditVerification", { valid: false, broken_at_seq: 4, reason: "records_deleted", sealed_segments: 1, lock_verified_segments: 0 })).toThrow(/reason/);
  });

  // ---- Exports (T-056, decision 0017) ----
  async function exportAs(who: Signed, body: unknown) {
    const response = await app.inject({
      method: "POST",
      url: `${ADMIN_PREFIX}/exports`,
      headers: { cookie: who.cookie, "x-csrf-token": who.csrf, "content-type": "application/json" },
      payload: JSON.stringify(body),
    });
    return { status: response.statusCode, headers: response.headers, raw: response.body };
  }
  async function exportEvents(context: TenantContext) {
    const rows = await database.withTenant(context, (client) =>
      client.query<{ actor: string; payload: Record<string, unknown> }>("SELECT actor, payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'export' ORDER BY seq", [context.tenantId]),
    );
    return rows.rows;
  }

  it("exports the caller's tenant's tickets as CSV with the fixed columns, audited before sending", async () => {
    const before = await exportEvents(contextA);
    const result = await exportAs(officerA, { kind: "tickets", format: "csv" });
    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toContain("text/csv");
    expect(String(result.headers["content-disposition"])).toMatch(/^attachment; filename="sentinelvoice-tickets-\d{8}T\d{6}Z\.csv"$/);
    const lines = result.raw.trimEnd().split("\r\n");
    expect(lines[0]).toBe("report_id,reference,status,severity_level,matrix_version,review_flag,escalated,reporter_token,immediate_risk,people_count,injured_count,injury_type,created_at");
    expect(lines.slice(1).map((line) => line.split(",")[0])).toEqual([plainA.reportId, escalatedA.reportId]);
    expect(result.raw).not.toContain(reportB.reportId);
    // Free-text report fields stay out: the seeded incident has location "Bay 4" and hazard "spill".
    expect(result.raw).not.toContain("Bay 4");
    expect(result.raw).not.toContain("spill");
    const after = await exportEvents(contextA);
    expect(after.slice(before.length)).toEqual([{ actor: officerA.userRef, payload: { kind: "tickets", format: "csv", row_count: 2 } }]);
  });

  it("exports audit records as JSON in chain order, only the caller's tenant's, and audits the range", async () => {
    const own = await store.listAudit(contextA, { afterSeq: 0, limit: 1000 });
    const other = await store.listAudit(contextB, { afterSeq: 0, limit: 1000 });
    const result = await exportAs(officerA, { kind: "audit", format: "json" });
    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toContain("application/json");
    const items = JSON.parse(result.raw) as { seq: number; hash: string; payload: string }[];
    expect(items.map((item) => item.hash)).toEqual(own.map((record) => record.hash));
    for (const record of other) expect(result.raw).not.toContain(record.hash);
    expect(items.every((item) => typeof item.payload === "string")).toBe(true);

    const empty = await exportAs(officerA, { kind: "audit", format: "csv", from: "2001-01-01T00:00:00Z", to: "2001-01-02T00:00:00Z" });
    expect(empty.status).toBe(200);
    expect(empty.raw.trimEnd().split("\r\n")).toHaveLength(1);
    expect((await exportEvents(contextA)).at(-1)).toEqual({
      actor: officerA.userRef,
      payload: { kind: "audit", format: "csv", row_count: 0, from: "2001-01-01T00:00:00.000Z", to: "2001-01-02T00:00:00.000Z" },
    });
  });

  it("includes both whole UTC days of the dashboard's date range (redesign phase 3)", async () => {
    const list = await call("GET", "/tickets", officerA);
    const created = (list.body?.["items"] as { report_id: string; created_at: string }[]).find((item) => item.report_id === plainA.reportId)?.created_at ?? "";
    const day = created.slice(0, 10);
    const dayBefore = new Date(Date.parse(`${day}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);
    const rows = async (from: string, to: string) => {
      const result = await exportAs(officerA, exportRequest({ kind: "tickets", format: "csv", from, to }));
      expect(result.status).toBe(200);
      return result.raw.trimEnd().split("\r\n").slice(1).map((line) => line.split(",")[0]);
    };
    expect(await rows(day, day)).toEqual([plainA.reportId, escalatedA.reportId]);
    expect(await rows(dayBefore, day)).toEqual([plainA.reportId, escalatedA.reportId]);
    expect(await rows(dayBefore, dayBefore)).toEqual([]);
  });

  it("refuses exports to roles without the export grants, bad requests and a body-supplied tenant, writing nothing", async () => {
    const before = await exportEvents(contextA);
    for (const who of [adminA, responderA]) {
      expect((await exportAs(who, { kind: "tickets", format: "csv" })).status).toBe(403);
      expect((await exportAs(who, { kind: "audit", format: "json" })).status).toBe(403);
    }
    for (const body of [
      {},
      { kind: "users", format: "csv" },
      { kind: "tickets", format: "xlsx" },
      { kind: "tickets", format: "csv", tenant_id: configB.tenant_id },
      { kind: "tickets", format: "csv", from: "2027-01-02T00:00:00Z", to: "2027-01-01T00:00:00Z" },
    ]) {
      const result = await exportAs(officerA, body);
      expect(result.status, JSON.stringify(body)).toBe(400);
      expect(result.raw).not.toContain(configB.tenant_id);
    }
    const noCsrf = await app.inject({
      method: "POST",
      url: `${ADMIN_PREFIX}/exports`,
      headers: { cookie: officerA.cookie, "content-type": "application/json" },
      payload: JSON.stringify({ kind: "tickets", format: "csv" }),
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(await exportEvents(contextA)).toEqual(before);
  });

  it("sends no file when the export cannot be audited", async () => {
    const failing = createAdminApp({
      store,
      audit: { append: () => Promise.reject(new Error("audit store down")), verifyAnchored: (context, seals) => audit.verifyAnchored(context, seals) },
      segments: new PostgresSegmentLedger(database),
      retention: new RetentionService({ store: new PostgresRetention(database), audit, ids: new SequentialIds("7f000000-0000-4000-8000"), logger: createLogger({ level: "error", clock, sink: () => undefined }) }),
      clock,
      ids: new SequentialIds("7f100000-0000-4000-8000"),
      logger: createLogger({ level: "error", clock, sink: () => undefined }),
    });
    await failing.ready();
    try {
      const response = await failing.inject({
        method: "POST",
        url: `${ADMIN_PREFIX}/exports`,
        headers: { cookie: officerA.cookie, "x-csrf-token": officerA.csrf, "content-type": "application/json" },
        payload: JSON.stringify({ kind: "tickets", format: "csv" }),
      });
      expect(response.statusCode).toBe(500);
      expect(response.headers["content-type"]).toContain("application/problem+json");
      expect(response.headers["content-disposition"]).toBeUndefined();
      expect(response.body).not.toContain(plainA.reportId);
    } finally {
      await failing.close();
    }
  });

  it("shows the tenant config without secrets and changes only editable settings with the ETag, audited", async () => {
    const read1 = await call("GET", "/tenant/config", adminA);
    expect(read1.status).toBe(200);
    expect(conforms("TenantConfigView", read1.body)).toBe(true);
    for (const leaked of ["secret:", configA.twilio_account_sid, "api_key_ref"]) expect(read1.raw).not.toContain(leaked);
    const etag = String(read1.headers["etag"]);
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    expect((await call("PATCH", "/tenant/config", adminA, { body: { consent_text: "x" } })).status).toBe(400);
    expect((await call("PATCH", "/tenant/config", adminA, { body: { llm: { provider: "openai" } }, headers: { "if-match": etag } })).status).toBe(400);
    expect((await call("PATCH", "/tenant/config", adminA, { body: { relay: { interrupt_sensitivity: "high", turn_min_silence_ms: 50, ignore_backchannel: true } }, headers: { "if-match": etag } })).status).toBe(400);
    expect((await call("PATCH", "/tenant/config", adminA, { body: { consent_text: "New consent." }, headers: { "if-match": `"${"0".repeat(64)}"` } })).status).toBe(412);

    const update = await call("PATCH", "/tenant/config", adminA, {
      body: { consent_text: "This call is recorded for safety reporting.", relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 800, ignore_backchannel: true }, retention: { reports_days: 400, transcripts_days: 30 } },
      headers: { "if-match": etag },
    });
    expect(update.status).toBe(200);
    expect(conforms("TenantConfigView", update.body)).toBe(true);
    expect(update.headers["etag"]).not.toBe(etag);
    const stored = await ownerPool.query<{ config: { consent_text: string; relay: Record<string, unknown>; retention: Record<string, unknown>; llm: unknown } }>(
      "SELECT config FROM tenants WHERE tenant_id = $1",
      [configA.tenant_id],
    );
    const config = stored.rows[0]?.config;
    expect(config?.consent_text).toBe("This call is recorded for safety reporting.");
    expect(config?.relay).toMatchObject({ interrupt_sensitivity: "low", turn_min_silence_ms: 800, dtmf_detection: true });
    expect(config?.retention).toMatchObject({ reports_days: 400, transcripts_days: 30, audio_days: 0 });
    expect(config?.llm).toEqual(JSON.parse(JSON.stringify(configA.llm)));
    expect(changed.at(-1)?.config.consent_text).toBe("This call is recorded for safety reporting.");
    // The old ETag no longer applies.
    expect((await call("PATCH", "/tenant/config", adminA, { body: { cross_region_opt_in: true }, headers: { "if-match": etag } })).status).toBe(412);

    // R-11: the dashboard sends the whole form. Resending the current values writes nothing, keeps the ETag and adds
    // no audit record; a save that changes one setting names only that setting.
    const etag2 = String(update.headers["etag"]);
    const notified = changed.length;
    const sameValues = {
      consent_text: "This call is recorded for safety reporting.",
      relay: { interrupt_sensitivity: "low", turn_min_silence_ms: 800, ignore_backchannel: true },
      retention: { reports_days: 400, transcripts_days: 30 },
    };
    const same = await call("PATCH", "/tenant/config", adminA, { body: sameValues, headers: { "if-match": etag2 } });
    expect(same.status).toBe(200);
    expect(conforms("TenantConfigView", same.body)).toBe(true);
    expect(same.headers["etag"]).toBe(etag2);
    expect(changed.length).toBe(notified);
    const oneChange = await call("PATCH", "/tenant/config", adminA, {
      body: { ...sameValues, relay: { ...sameValues.relay, interrupt_sensitivity: "high" } },
      headers: { "if-match": etag2 },
    });
    expect(oneChange.status).toBe(200);
    expect(oneChange.headers["etag"]).not.toBe(etag2);

    const events = await database.withTenant(contextA, (client) =>
      client.query<{ actor: string; payload: Record<string, unknown> }>(
        "SELECT actor, payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'config_change' ORDER BY seq",
        [configA.tenant_id],
      ),
    );
    expect(events.rows).toEqual([
      { actor: adminA.userRef, payload: { change: "tenant_config", consent_text: true, relay: true, retention: true } },
      { actor: adminA.userRef, payload: { change: "tenant_config", relay: true } },
    ]);
    // Tenant B is unchanged.
    const b = await call("GET", "/tenant/config", adminB);
    expect((b.body?.["editable"] as { consent_text: string }).consent_text).toBe(configB.consent_text);
  });

  it("refuses at the database level another tenant's config and keys that are not editable", async () => {
    await expect(database.withTenant(contextA, (client) => client.query("SELECT * FROM update_tenant_config($1, $2, $3)", [configB.tenant_id, "0".repeat(64), "{}"]))).rejects.toThrow(/transaction tenant/);
    await expect(
      database.withTenant(contextA, (client) => client.query("SELECT * FROM update_tenant_config($1, $2, $3)", [configA.tenant_id, "0".repeat(64), JSON.stringify({ twilio_account_sid: "x" })])),
    ).rejects.toThrow(/only editable settings/);
    await expect(database.withTenant(contextA, (client) => client.query("UPDATE tenants SET config = '{}' WHERE tenant_id = $1", [configA.tenant_id]))).rejects.toThrow(/permission denied/);
  });

  it("manages users and roles within the tenant, keeps a Tenant Admin and audits role changes", async () => {
    const users = await call("GET", "/users", adminA);
    expect(users.status).toBe(200);
    expect(conforms("UserPage", users.body)).toBe(true);
    const refs = (users.body?.["items"] as { user_ref: string }[]).map((user) => user.user_ref);
    expect(refs).toContain(officerA.userRef);
    expect(refs).not.toContain(officerB.userRef);
    const update = await call("PUT", `/users/${officerA.userRef}/roles`, adminA, { body: { roles: ["compliance_officer", "on_call_responder"] } });
    expect(update.status).toBe(200);
    expect(conforms("User", update.body)).toBe(true);
    expect(update.body?.["roles"]).toEqual(["compliance_officer", "on_call_responder"]);
    expect((await call("PUT", `/users/${officerB.userRef}/roles`, adminA, { body: { roles: [] } })).status).toBe(404);
    // Tenant B has one admin: removing that role is refused.
    const last = await call("PUT", `/users/${adminB.userRef}/roles`, adminB, { body: { roles: ["compliance_officer"] } });
    expect(last.status).toBe(409);
    expect(conforms("Problem", last.body)).toBe(true);
    const events = await database.withTenant(contextA, (client) =>
      client.query<{ payload: Record<string, unknown> }>("SELECT payload FROM audit_log WHERE tenant_id = $1 AND event_type = 'config_change' AND payload ->> 'change' = 'user_roles'", [configA.tenant_id]),
    );
    expect(events.rows.map((row) => row.payload)).toEqual([{ change: "user_roles", user_ref: officerA.userRef, roles: "compliance_officer.on_call_responder" }]);
  });

  it("deletes personal data through the T-044 function, audited with the admin as actor", async () => {
    const person = "tok_PERSONTODELETE00001";
    await database.withTenant(contextA, (client) =>
      client.query("INSERT INTO personal_data_map (tenant_id, token, kind, value) VALUES ($1, $2, 'display_name', 'Synthetic Person')", [configA.tenant_id, person]),
    );
    const result = await call("POST", "/personal-data-deletions", adminA, { body: { token: person } });
    expect(result.status).toBe(200);
    expect(conforms("PersonalDataDeletionResult", result.body)).toBe(true);
    expect(result.body).toEqual({ personal_values_deleted: 1, employees_deleted: 0, transcripts_deleted: 0 });
    const event = await database.withTenant(contextA, (client) =>
      client.query<{ actor: string }>("SELECT actor FROM audit_log WHERE tenant_id = $1 AND event_type = 'personal_data_deleted'", [configA.tenant_id]),
    );
    expect(event.rows.map((row) => row.actor)).toEqual([adminA.userRef]);
  });

  it("sends security headers and no input values in errors", async () => {
    const result = await call("GET", "/tickets?status=<b>bold</b>", officerA);
    expect(result.status).toBe(400);
    expect(result.raw).not.toContain("<b>");
    for (const header of ["cache-control", "x-content-type-options", "content-security-policy", "referrer-policy"]) expect(result.headers[header], header).toBeDefined();
    expect(result.headers["cache-control"]).toBe("no-store");
  });

  it("logs out: the session row is deleted, the cookie cleared and the next call refused", async () => {
    const who = await signIn(contextA, ["compliance_officer"]);
    const result = await call("POST", "/session/logout", who);
    expect(result.status).toBe(204);
    expect(String(result.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await call("GET", "/session", who)).status).toBe(401);
  });

  // Last in the file: it adds 10001 synthetic tickets to tenant B, dated 2001. They are not deleted: deleting 10001
  // reports and calls runs a foreign-key check per row and took longer than the test timeout, and this file's
  // database (sentinelvoice_test_admin) is dropped and created again by beforeAll on every run.
  it("refuses an export of more than 10000 rows with 422, sends nothing and audits nothing", async () => {
    const at = new Date("2001-01-01T12:00:00.000Z");
    const bulk = async (sql: string[]) => {
      const client = await ownerPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [configB.tenant_id]);
        for (const statement of sql) await client.query(statement, [configB.tenant_id, correlationId, at]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    const series = "generate_series(1, 10001) AS g";
    await bulk([
      `INSERT INTO calls (tenant_id, call_id, call_sid_hash, correlation_id, started_at)
       SELECT $1, md5('bulk-call-' || g)::uuid, encode(sha256(convert_to('bulk-call-' || g, 'UTF8')), 'hex'), $2, $3 FROM ${series}`,
      `INSERT INTO reports (tenant_id, report_id, call_id, version, slots, created_at, updated_at)
       SELECT $1, md5('bulk-report-' || g)::uuid, md5('bulk-call-' || g)::uuid, 1, '{}'::jsonb, $3, $3 FROM ${series} WHERE $2::uuid IS NOT NULL`,
      `INSERT INTO tickets (tenant_id, report_id, idempotency_key, status, created_at, updated_at, payload)
       SELECT $1, md5('bulk-report-' || g)::uuid, encode(sha256(convert_to('bulk-key-' || g, 'UTF8')), 'hex'), 'pending', $3, $3, '{}'::jsonb FROM ${series} WHERE $2::uuid IS NOT NULL`,
    ]);
    {
      const before = await exportEvents(contextB);
      const result = await exportAs(officerB, { kind: "tickets", format: "csv", from: "2001-01-01T00:00:00Z", to: "2001-01-02T00:00:00Z" });
      expect(result.status).toBe(422);
      expect(result.headers["content-type"]).toContain("application/problem+json");
      expect(result.headers["content-disposition"]).toBeUndefined();
      expect(JSON.parse(result.raw)).toMatchObject({ status: 422, code: "SV-EXPORT-001" });
      expect(await exportEvents(contextB)).toEqual(before);
      // Exactly at the limit is allowed: remove one ticket and export the same range.
      await bulk([
        "DELETE FROM tickets WHERE tenant_id = $1 AND idempotency_key = encode(sha256(convert_to('bulk-key-1', 'UTF8')), 'hex') AND created_at = $3 AND $2::uuid IS NOT NULL",
      ]);
      const atLimit = await exportAs(officerB, { kind: "tickets", format: "json", from: "2001-01-01T00:00:00Z", to: "2001-01-02T00:00:00Z" });
      expect(atLimit.status).toBe(200);
      expect((JSON.parse(atLimit.raw) as unknown[]).length).toBe(10_000);
      expect((await exportEvents(contextB)).at(-1)?.payload).toMatchObject({ kind: "tickets", format: "json", row_count: 10_000 });
    }
  });
});
