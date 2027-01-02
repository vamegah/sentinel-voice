// T-052 acceptance on a real local PostgreSQL: "shows live ticket and audit trail for a synthetic call". The admin
// server serves the dashboard pages with a self-only security policy, and the dashboard's own API client
// (src/admin/web/api.ts) and views (src/admin/web/render.ts) are run against it, signed in as a synthetic user:
// a synthetic call's ticket and audit records appear, and a new call's ticket appears on the next refresh.
// This checks the data path and the pages' headers, not rendering in a real browser (decision 0014 D).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { createAdminServer, DASHBOARD_CSP, type AdminServer } from "../../src/admin/server.js";
import { hashSessionId, newSessionSecrets, SESSION_ABSOLUTE_MS } from "../../src/admin/session.js";
import { AdminClient, ApiError, failureText } from "../../src/admin/web/api.js";
import { auditView, textOf, ticketDetailView, ticketsView } from "../../src/admin/web/render.js";
import type { Role } from "../../src/domain/rbac.js";
import { createLogger } from "../../src/observability/log.js";
import { PostgresAdminStore } from "../../src/persistence/admin.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { createRepositories } from "../../src/persistence/repositories.js";
import { PostgresRetention, RetentionService } from "../../src/persistence/retention.js";
import { PostgresSegmentLedger } from "../../src/persistence/seal.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_dashboard";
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
const config = parseTenantConfig(demoTenantConfig());
const context = issueTenantContext({ tenantId: config.tenant_id, tenantRef: config.tenant_ref, region: config.region, correlationId: "8e9f0a1b-2c3d-4e4f-9a5b-6c7d8e9f0a1b" });

describe.skipIf(adminUrl === undefined)("dashboard on PostgreSQL (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;
  let store: PostgresAdminStore;
  let audit: PostgresAuditStore;
  let server: AdminServer;
  let base = "";
  const scriptsDir = mkdtempSync(join(tmpdir(), "sv-dashboard-"));
  const clock = new FakeClock(new Date());

  async function signIn(roles: readonly Role[]): Promise<AdminClient> {
    const userRef = await store.signIn(context, { subjectHash: createHash("sha256").update(randomUUID()).digest("hex"), newUserRef: `tok_DASH${randomUUID().replace(/-/g, "").slice(0, 16)}`, at: clock.now() });
    await database.withTenant(context, async (client) => {
      for (const role of roles) await client.query("INSERT INTO admin_user_roles (tenant_id, user_ref, role) VALUES ($1, $2, $3)", [context.tenantId, userRef, role]);
    });
    const { sessionId, csrfToken } = newSessionSecrets();
    await store.createSession(context, { sessionHash: hashSessionId(sessionId), userRef, csrfToken, createdAt: clock.now(), expiresAt: new Date(clock.now().getTime() + SESSION_ABSOLUTE_MS) });
    return new AdminClient({ base: `${base}/admin/api/v1`, headers: { cookie: `sv_session=${sessionId}` } });
  }

  /** A synthetic call that ended with a ticket, as the orchestrator stores it. */
  async function synthesizeCall(ctx: TenantContext, location: string, level: "S1" | "S3"): Promise<string> {
    const repositories = createRepositories(database);
    const at = clock.now();
    const callId = randomUUID();
    const reportId = randomUUID();
    const key = createHash("sha256").update(reportId).digest("hex");
    await repositories.calls.create(ctx, { callId, callSid: `CALL-${callId}`, startedAt: at });
    await audit.append(ctx, { callId: reportId, eventType: "call_start", eventKey: "start", actor: "system", payload: { attempt: 1 } });
    await repositories.reports.save(ctx, { reportId, callId, version: 1, slots: { location }, severityLevel: level, matrixVersion: "1.0.0", reviewFlag: false }, at);
    await audit.append(ctx, { callId: reportId, eventType: "severity_decided", eventKey: "severity", actor: "system", payload: { level } });
    await audit.append(ctx, { callId: reportId, eventType: "report_finalized", eventKey: "final", actor: "system", payload: { version: 1 } });
    await repositories.tickets.begin(ctx, {
      reportId,
      idempotencyKey: key,
      payload: {
        schema_version: "1.0.0",
        idempotency_key: key,
        report_id: reportId,
        report_version: 1,
        correlation_id: ctx.correlationId,
        created_at: at.toISOString(),
        reporter_token: "tok_SYNTHREPORTER000001",
        severity: { level, matrix_version: "1.0.0", review_flag: false },
        escalated: false,
        incident: { location, hazard_type: "spill", immediate_risk: "no" },
      },
      at,
    });
    await repositories.tickets.recordAttempt(ctx, { idempotencyKey: key, attempt: 1, outcome: "acked", at, reference: `SV-${String(Math.floor(Math.random() * 9000) + 1000)}` });
    await audit.append(ctx, { callId: reportId, eventType: "ticket_created", eventKey: "ticket", actor: "system", payload: { attempt: 1 } });
    return reportId;
  }

  beforeAll(async () => {
    mkdirSync(join(scriptsDir, "browser"));
    writeFileSync(join(scriptsDir, "browser", "main.js"), "export {};\n");
    writeFileSync(join(scriptsDir, "api.js"), "export {};\n");
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, migrations);
    await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
      config.tenant_id,
      config.tenant_ref,
      config.twilio_account_sid,
      config.region,
      JSON.stringify(config),
    ]);
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 4 });
    database = new TenantDatabase(servicePool);
    store = new PostgresAdminStore(database);
    audit = new PostgresAuditStore(database, clock);
    const logger = createLogger({ level: "error", clock, sink: () => undefined });
    const ids = new SequentialIds("8a000000-0000-4000-8000");
    server = createAdminServer(
      {
        store,
        audit,
        segments: new PostgresSegmentLedger(database),
        retention: new RetentionService({ store: new PostgresRetention(database), audit, ids, logger }),
        clock,
        ids,
        logger,
        web: { staticDir: join(process.cwd(), "src", "admin", "web", "static"), scriptsDir },
      },
      { host: "127.0.0.1", port: 0 },
    );
    base = `http://127.0.0.1:${String(await server.start())}`;
  });
  afterAll(async () => {
    await server.stop();
    await servicePool.end();
    await ownerPool.end();
    rmSync(scriptsDir, { recursive: true, force: true });
  });

  it("serves the page with a self-only policy, no inline script or style and no event handlers", async () => {
    const redirect = await fetch(`${base}/admin`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/admin/");
    const page = await fetch(`${base}/admin/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toBe(DASHBOARD_CSP);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await page.text();
    for (const script of html.match(/<script\b[^>]*>/g) ?? []) expect(script).toMatch(/\ssrc="\/admin\/assets\//);
    expect(html).not.toMatch(/<script\b[^>]*>\s*[^<\s]/);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=|<style/i);
  });

  it("serves only the built files and the stylesheet, nothing else", async () => {
    const script = await fetch(`${base}/admin/assets/browser/main.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect((await fetch(`${base}/admin/assets/styles.css`)).headers.get("content-type")).toContain("text/css");
    // Redesign: vendored icons are served as images by exact name; the license and unknown names are not.
    const icon = await fetch(`${base}/admin/assets/icons/ticket.svg`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    for (const path of ["nothing.js", "../package.json", "%2e%2e/%2e%2e/package.json", "browser/../../package.json", "browser", "icons/LICENSE", "icons/nothing.svg", "icons"]) {
      expect((await fetch(`${base}/admin/assets/${path}`)).status, path).toBe(404);
    }
    // fetch() resolves "..", even percent-encoded, before sending; node:http sends the path exactly as written.
    const rawStatus = (path: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        // Options, not a URL string: a URL string is parsed (and its dot segments resolved) before sending.
        get({ host: "127.0.0.1", port: new URL(base).port, path }, (response) => {
          response.resume();
          resolve(response.statusCode);
        }).on("error", reject);
      });
    expect(await rawStatus("/admin/assets/icons/ticket.svg")).toBe(200);
    for (const path of ["icons/../styles.css", "icons/%2e%2e/styles.css", "icons/../icons/ticket.svg", "icons/../../../package.json", "..%2f..%2fpackage.json"]) {
      expect(await rawStatus(`/admin/assets/${path}`), path).toBe(404);
    }
  });

  it("shows a synthetic call's ticket and audit trail, and a new call's ticket on the next refresh", async () => {
    const reportId = await synthesizeCall(context, "Bay 4 loading dock", "S3");
    const officer = await signIn(["compliance_officer"]);
    const session = await officer.session();
    expect(session.roles).toEqual(["compliance_officer"]);

    const list = await officer.tickets();
    expect(list.items.map((item) => item.report_id)).toContain(reportId);
    const listText = textOf(ticketsView(list, {}, clock.now().toISOString()));
    expect(listText).toContain("S3");
    // Redesign 2026-12-31: status "acked" is shown as "Delivered".
    expect(listText).toContain("Delivered");

    const detail = await officer.ticket(reportId);
    const detailText = textOf(ticketDetailView(detail));
    expect(detailText).toContain("Bay 4 loading dock");
    expect(detailText).toContain("Severity (rules engine)");

    const trail = await officer.audit({ reportId });
    expect(trail.items.map((record) => record.event_type)).toEqual(["call_start", "severity_decided", "report_finalized", "ticket_created"]);
    const verification = await officer.verify();
    expect(verification.valid).toBe(true);
    expect(textOf(auditView(trail, verification, clock.now().toISOString(), reportId))).toContain("Chain valid");

    // A new call while the page is open: the next 5-second refresh (the same request) shows it first.
    clock.advance(5000);
    const next = await synthesizeCall(context, "Tank farm north", "S1");
    const refreshed = await officer.tickets();
    expect(refreshed.items[0]?.report_id).toBe(next);
    expect(textOf(ticketsView(refreshed, {}, clock.now().toISOString()))).toContain("S1");
  });

  it("saves settings with the ETag and CSRF token through the client, and explains a stale form", async () => {
    const admin = await signIn(["tenant_admin"]);
    await admin.session();
    const current = await admin.config();
    const saved = await admin.saveConfig({ consent_text: "This call is recorded for safety reporting." }, current.etag);
    expect(saved.view.editable.consent_text).toBe("This call is recorded for safety reporting.");
    try {
      await admin.saveConfig({ consent_text: "Stale change." }, current.etag);
      expect.unreachable("a stale ETag must be refused");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect(failureText(error)).toBe("The settings changed since you opened them. Reload and try again.");
    }
  });

  it("refuses the client's calls once the session is gone, and other roles' pages", async () => {
    const officer = await signIn(["compliance_officer"]);
    await officer.session();
    await expect(officer.users()).rejects.toMatchObject({ status: 403 });
    await officer.logout();
    await expect(officer.tickets()).rejects.toMatchObject({ status: 401 });
    expect(failureText(new ApiError(401, undefined, undefined))).toBe("Your session ended. Sign in again.");
  });
});
