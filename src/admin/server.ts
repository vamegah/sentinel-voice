// Admin API server (T-050; contracts/openapi/admin.json; decisions 0011 and 0012). Its own Fastify instance on
// its own port, under /admin/api/v1. Every route, in this order:
//   1. resolves the session from the sv_session cookie (hash only) and drops expired or idle sessions: else 401;
//   2. for a request that changes state, checks X-CSRF-Token against the session's token: else 403;
//   3. checks the route's RBAC action against the session's roles (src/domain/rbac.ts, deny by default): else 403;
//   4. runs the handler under the session's tenant context only. No tenant ID is read from the request.
// Something the caller may not see answers 404. Errors are problem details without input values.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { grantFor, roles as allRoles, type Action, type Role } from "../domain/rbac.js";
import { errorFields, type Logger } from "../observability/log.js";
import { CallTracing, type StageSpan } from "../observability/trace.js";
import type { PostgresAdminStore, ResolvedSession } from "../persistence/admin.js";
import type { PostgresAuditStore } from "../persistence/audit.js";
import type { RetentionService } from "../persistence/retention.js";
import type { SegmentLedgerPort } from "../persistence/seal.js";
import type { ClockPort } from "../ports/clock.js";
import type { IdPort } from "../ports/id.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import { parseTenantConfig, type TenantConfig } from "../tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../tenancy/context.js";
import { HttpProblem, problems } from "./problem.js";
import { registerSso, type SsoDependencies } from "./sso.js";
import { CLEARED_SESSION_COOKIE, CSRF_HEADER, csrfMatches, hashSessionId, sessionIdFromCookie, sessionLive } from "./session.js";
import {
  auditView,
  changedKeys,
  configUpdateSchema,
  configView,
  deletionSchema,
  mergeConfig,
  noticeView,
  page,
  pageLimit,
  parseOr400,
  refCursor,
  roleUpdateSchema,
  seqCursor,
  ticketDetailView,
  ticketView,
  timeCursor,
  tokenPattern,
  userView,
  uuidPattern,
} from "./views.js";

import { EXPORT_ROW_LIMIT, auditRecord, encodeExport, exportRequestSchema, ticketRecord } from "./export.js";

export const ADMIN_PREFIX = "/admin/api/v1";
const BODY_LIMIT_BYTES = 64 * 1024;
/** The caller blocklist may hold up to 10000 hashes. */
const CONFIG_BODY_LIMIT_BYTES = 1024 * 1024;

export interface AdminDependencies {
  readonly store: PostgresAdminStore;
  readonly audit: Pick<PostgresAuditStore, "append" | "verifyAnchored">;
  readonly segments: Pick<SegmentLedgerPort, "list">;
  readonly retention: Pick<RetentionService, "deletePersonalData">;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger: Logger;
  /** Called after a config change, so the service's cached tenant config is replaced (decision 0012 D). */
  readonly onConfigChanged?: (tenant: ResolvedTenant) => void;
  /** Sign-in routes (T-051); absent when SENTINEL_ADMIN_PUBLIC_URL is not set, so nobody can sign in. */
  readonly sso?: SsoDependencies;
  /** Dashboard files (T-052): the HTML and CSS folder and the compiled browser scripts (dist/web). */
  readonly web?: { readonly staticDir: string; readonly scriptsDir: string };
  /** One span per request (T-053, decision 0018); the global tracer when absent. */
  readonly tracing?: CallTracing;
}

/** Self-only policy for the dashboard pages (decision 0014): no inline script or style, no other origin. */
export const DASHBOARD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

function listFiles(directory: string, prefix = ""): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
  );
}

/**
 * Serves the dashboard at /admin/ and its files at /admin/assets/<path>. The files are read once at start into an
 * allowlist keyed by exact path, so a request can never name a file outside it.
 */
function registerDashboard(app: FastifyInstance, web: { staticDir: string; scriptsDir: string }, log: Logger): void {
  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const path of listFiles(web.scriptsDir).filter((name) => name.endsWith(".js"))) {
    assets.set(path, { type: "text/javascript; charset=utf-8", body: readFileSync(join(web.scriptsDir, path)) });
  }
  const styles = join(web.staticDir, "styles.css");
  if (existsSync(styles)) assets.set("styles.css", { type: "text/css; charset=utf-8", body: readFileSync(styles) });
  // Vendored Lucide icons (ISC, static/icons/LICENSE), drawn as CSS masks so views never emit SVG (redesign).
  const icons = join(web.staticDir, "icons");
  if (existsSync(icons)) {
    for (const name of readdirSync(icons).filter((file) => /^[a-z0-9-]{1,40}\.svg$/.test(file))) {
      assets.set(`icons/${name}`, { type: "image/svg+xml", body: readFileSync(join(icons, name)) });
    }
  }
  const indexPath = join(web.staticDir, "index.html");
  const index = existsSync(indexPath) ? readFileSync(indexPath) : undefined;
  if (index === undefined || !assets.has("browser/main.js")) log.warn("admin.dashboard_files_missing", { reason_code: "run_npm_build" });

  app.get("/admin", async (_request, reply) => await reply.code(302).header("location", "/admin/").send());
  app.get("/admin/", async (_request, reply) => {
    if (index === undefined) throw problems.notFound();
    return await reply.code(200).type("text/html; charset=utf-8").header("content-security-policy", DASHBOARD_CSP).send(index);
  });
  app.get("/admin/assets/*", async (request, reply) => {
    const path = (request.params as { "*"?: string })["*"] ?? "";
    const asset = assets.get(path);
    if (asset === undefined) throw problems.notFound();
    return await reply.code(200).type(asset.type).header("content-security-policy", DASHBOARD_CSP).send(asset.body);
  });
}

interface Caller {
  readonly session: ResolvedSession;
  readonly sessionHash: string;
  readonly context: TenantContext;
  readonly roles: readonly Role[];
  /** Strongest grant the caller holds for the route's action: "any", or "assigned" for restricted readers. */
  readonly grant: "any" | "assigned";
}

type Handler = (caller: Caller, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

function isRole(value: string): value is Role {
  return (allRoles as readonly string[]).includes(value);
}

/** Strongest grant over all of the caller's roles for every needed action, or undefined if any action is denied. */
function grantForAll(roleList: readonly Role[], needed: readonly Action[]): "any" | "assigned" | undefined {
  let result: "any" | "assigned" = "any";
  for (const action of needed) {
    const grants = roleList.map((role) => grantFor(role, action)).filter((grant) => grant !== "none");
    if (grants.length === 0) return undefined;
    if (!grants.includes("any")) result = "assigned";
  }
  return result;
}

function query(request: FastifyRequest): Record<string, unknown> {
  return (request.query ?? {}) as Record<string, unknown>;
}

export function createAdminApp(deps: AdminDependencies): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT_BYTES, trustProxy: false });
  const log = deps.logger.child({ fields: { route: "admin" } });
  const tracing = deps.tracing ?? new CallTracing();

  // Request spans: route template and method at the start, roles once the session is known, status at the end.
  // The requested URL, query, body, cookies and headers are never recorded.
  const spans = new WeakMap<FastifyRequest, StageSpan & { end(): void }>();
  app.addHook("onRequest", (request, _reply, done) => {
    spans.set(request, tracing.begin("admin_request", { route: request.routeOptions.url ?? "(unmatched)", method: request.method }));
    done();
  });
  const endSpan = (request: FastifyRequest, statusCode: number | undefined): void => {
    const span = spans.get(request);
    if (span === undefined) return;
    spans.delete(request);
    if (statusCode === undefined) {
      span.set({ outcome: "aborted" });
      span.fail();
    } else {
      span.set({ status_code: statusCode });
      if (statusCode >= 500) span.fail();
    }
    span.end();
  };
  app.addHook("onResponse", (request, reply, done) => {
    endSpan(request, reply.statusCode);
    done();
  });
  app.addHook("onRequestAbort", (request, done) => {
    endSpan(request, undefined);
    done();
  });

  app.addHook("onSend", (_request, reply, payload, done) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    // Dashboard pages set their own (self-only) policy; everything else gets none at all.
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    done(null, payload);
  });

  if (deps.web !== undefined) registerDashboard(app, deps.web, log);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpProblem) {
      void reply.code(error.problem.status).type("application/problem+json").send(error.problem);
      return;
    }
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      // Fastify's own refusals (malformed JSON, body too large, wrong content type): no input echoed.
      const problem = status === 413 ? { ...problems.badRequest(["(body)"]).problem, status: 413, title: "Body too large" } : problems.badRequest(["(body)"]).problem;
      void reply.code(problem.status).type("application/problem+json").send(problem);
      return;
    }
    log.error("admin.unhandled", errorFields(error));
    void reply.code(500).type("application/problem+json").send(problems.internal().problem);
  });

  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).type("application/problem+json").send(problems.notFound().problem);
  });

  async function authenticate(request: FastifyRequest, changesState: boolean): Promise<Omit<Caller, "grant">> {
    const sessionId = sessionIdFromCookie(request.headers.cookie);
    if (sessionId === undefined) throw problems.unauthenticated();
    const sessionHash = hashSessionId(sessionId);
    const session = await deps.store.resolveSession(sessionHash);
    if (session === undefined) throw problems.unauthenticated();
    const context = issueTenantContext({ tenantId: session.tenantId, tenantRef: session.tenantRef, region: session.region, correlationId: deps.ids.newId() });
    const now = deps.clock.now();
    if (!sessionLive(session, now)) {
      await deps.store.deleteSession(context, sessionHash);
      throw problems.unauthenticated();
    }
    if (changesState && !csrfMatches(request.headers[CSRF_HEADER], session.csrfToken)) throw problems.csrf();
    await deps.store.touchSession(context, sessionHash, now);
    return { session, sessionHash, context, roles: session.roles.filter(isRole) };
  }

  function route(method: "GET" | "POST" | "PUT" | "PATCH", path: string, needed: "session" | readonly Action[], handler: Handler, bodyLimit?: number): void {
    app.route({
      method,
      url: `${ADMIN_PREFIX}${path}`,
      ...(bodyLimit === undefined ? {} : { bodyLimit }),
      handler: async (request, reply) => {
        const base = await authenticate(request, method !== "GET");
        spans.get(request)?.set({ tenant_ref: base.context.tenantRef, roles: base.roles.length === 0 ? "none" : base.roles.join(",") });
        let grant: "any" | "assigned" = "any";
        if (needed !== "session") {
          const found = grantForAll(base.roles, needed);
          if (found === undefined) {
            log.warn("admin.denied", { tenant_ref: base.context.tenantRef, reason_code: "no_role_grants_action" });
            throw problems.forbidden();
          }
          grant = found;
        }
        return await handler({ ...base, grant }, request, reply);
      },
    });
  }

  async function currentConfig(caller: Caller): Promise<{ config: TenantConfig; stored: unknown; etag: string }> {
    const stored = await deps.store.readConfig(caller.context);
    if (stored === undefined) throw problems.notFound();
    return { config: parseTenantConfig(stored.config), stored: stored.config, etag: stored.etag };
  }

  // ---- Sign-in (T-051): the only routes without a session ----
  if (deps.sso !== undefined) registerSso(app, ADMIN_PREFIX, deps.sso);

  // ---- Session ----
  route("GET", "/session", "session", (caller) =>
    Promise.resolve({
      user_ref: caller.session.userRef,
      tenant_ref: caller.session.tenantRef,
      roles: [...caller.roles],
      csrf_token: caller.session.csrfToken,
      expires_at: caller.session.expiresAt.toISOString(),
    }),
  );
  route("POST", "/session/logout", "session", async (caller, _request, reply) => {
    await deps.store.deleteSession(caller.context, caller.sessionHash);
    return await reply.code(204).header("set-cookie", CLEARED_SESSION_COOKIE).send();
  });

  // ---- Tickets ----
  route("GET", "/tickets", ["ticket.read"], async (caller, request) => {
    const q = query(request);
    const limit = pageLimit(q["limit"]);
    const status = q["status"];
    const severity = q["severity"];
    if (status !== undefined && (typeof status !== "string" || !["pending", "acked", "retrying", "dead"].includes(status))) throw problems.badRequest(["status"]);
    if (severity !== undefined && (typeof severity !== "string" || !["S1", "S2", "S3", "S4"].includes(severity))) throw problems.badRequest(["severity"]);
    const after = timeCursor(q["cursor"], /^[0-9a-f]{64}$/);
    const rows = await deps.store.listTickets(caller.context, {
      limit: limit + 1,
      escalatedOnly: caller.grant !== "any",
      ...(after === undefined ? {} : { after }),
      ...(typeof status === "string" ? { status } : {}),
      ...(typeof severity === "string" ? { severity } : {}),
    });
    return page(rows, limit, ticketView, (row) => ({ at: row.createdAt.toISOString(), key: row.idempotencyKey }));
  });
  route("GET", "/tickets/:reportId", ["ticket.read"], async (caller, request) => {
    const reportId = (request.params as { reportId?: string }).reportId ?? "";
    if (!uuidPattern.test(reportId)) throw problems.badRequest(["reportId"]);
    const row = await deps.store.getTicket(caller.context, reportId, caller.grant !== "any");
    if (row === undefined) throw problems.notFound();
    return ticketDetailView(row);
  });

  // ---- Audit ----
  route("GET", "/audit", ["audit.read"], async (caller, request) => {
    const q = query(request);
    const limit = pageLimit(q["limit"]);
    const reportId = q["reportId"];
    if (reportId !== undefined && (typeof reportId !== "string" || !uuidPattern.test(reportId))) throw problems.badRequest(["reportId"]);
    const rows = await deps.store.listAudit(caller.context, { afterSeq: seqCursor(q["cursor"]), limit: limit + 1, ...(typeof reportId === "string" ? { reportId } : {}) });
    return page(rows, limit, auditView, (row) => ({ seq: row.seq }));
  });
  // Threat-model F-06: the chain is checked against the sealed segments too, so removing the newest sealed records
  // (or the whole chain) is reported; unsealed_records says how many newest records no seal covers yet.
  route("GET", "/audit/verification", ["audit.read"], async (caller) => {
    const segments = await deps.segments.list(caller.context);
    const result = await deps.audit.verifyAnchored(
      caller.context,
      segments.map((segment) => ({ lastSeq: segment.lastSeq, lastHash: segment.lastHash })),
    );
    return {
      valid: result.valid,
      ...(result.valid ? { records: result.records, unsealed_records: result.unsealedRecords } : { broken_at_seq: result.brokenAtSeq, reason: result.reason }),
      sealed_segments: segments.length,
      lock_verified_segments: segments.filter((segment) => segment.status === "lock_verified").length,
    };
  });

  // ---- Exports (T-056) ----
  // Decision 0017. The route gate needs both export actions (only the Compliance Officer holds them); the kind's own
  // action is checked again and must be an unrestricted grant. Rows are read under the caller's tenant only; the
  // export is audited before the file is sent, so an audit failure sends nothing.
  route("POST", "/exports", ["ticket.export", "audit.export"], async (caller, request, reply) => {
    const body = parseOr400(exportRequestSchema, request.body);
    if (grantForAll(caller.roles, [body.kind === "tickets" ? "ticket.export" : "audit.export"]) !== "any") throw problems.forbidden();
    const range = {
      ...(body.from === undefined ? {} : { from: new Date(body.from) }),
      ...(body.to === undefined ? {} : { to: new Date(body.to) }),
      limit: EXPORT_ROW_LIMIT + 1,
    };
    const records =
      body.kind === "tickets"
        ? (await deps.store.exportTickets(caller.context, range)).map(ticketRecord)
        : (await deps.store.exportAudit(caller.context, range)).map(auditRecord);
    if (records.length > EXPORT_ROW_LIMIT) throw problems.exportTooLarge(EXPORT_ROW_LIMIT);
    const now = deps.clock.now();
    const file = encodeExport(body, records, now);
    await deps.audit.append(caller.context, {
      eventType: "export",
      eventKey: `export.${deps.ids.newId()}`,
      actor: caller.session.userRef,
      payload: {
        kind: body.kind,
        format: body.format,
        row_count: records.length,
        ...(body.from === undefined ? {} : { from: range.from?.toISOString() ?? "" }),
        ...(body.to === undefined ? {} : { to: range.to?.toISOString() ?? "" }),
      },
    });
    return await reply.code(200).type(file.contentType).header("content-disposition", `attachment; filename="${file.fileName}"`).send(file.body);
  });

  // ---- Tenant config ----
  route("GET", "/tenant/config", ["config.read"], async (caller, _request, reply) => {
    const current = await currentConfig(caller);
    void reply.header("etag", `"${current.etag}"`);
    return configView(current.config);
  });
  route(
    "PATCH",
    "/tenant/config",
    ["config.manage"],
    async (caller, request, reply) => {
      const ifMatch = request.headers["if-match"];
      const expected = typeof ifMatch === "string" ? /^(?:W\/)?"?([0-9a-f]{64})"?$/.exec(ifMatch.trim())?.[1] : undefined;
      if (expected === undefined) throw problems.badRequest(["If-Match"]);
      const changes = parseOr400(configUpdateSchema, request.body);
      const current = await currentConfig(caller);
      if (current.etag !== expected) throw problems.precondition();
      // The merged config must still be a valid tenant config before anything is written.
      const merged = mergeConfig(current.stored, changes);
      const next = (() => {
        try {
          return parseTenantConfig(merged);
        } catch {
          throw problems.badRequest(Object.keys(changes));
        }
      })();
      // The audit names only settings whose effective value changes (contract: "the changed field names"). The
      // dashboard sends the whole form, so a save without changes writes nothing and adds no audit record.
      const changed = changedKeys(current.config, next);
      if (changed.length === 0) {
        void reply.header("etag", `"${current.etag}"`);
        return configView(current.config);
      }
      const updated = await deps.store.updateConfig(caller.context, expected, changes);
      if (updated === "stale") throw problems.precondition();
      const config = parseTenantConfig(updated);
      const fields = Object.fromEntries(changed.map((key) => [key, true]));
      await deps.audit.append(caller.context, {
        eventType: "config_change",
        eventKey: `config.${deps.ids.newId()}`,
        actor: caller.session.userRef,
        payload: { change: "tenant_config", ...fields },
      });
      deps.onConfigChanged?.({ context: caller.context, config });
      const after = await deps.store.readConfig(caller.context);
      if (after !== undefined) void reply.header("etag", `"${after.etag}"`);
      return configView(config);
    },
    CONFIG_BODY_LIMIT_BYTES,
  );

  // ---- Users and roles ----
  route("GET", "/users", ["users.manage"], async (caller, request) => {
    const q = query(request);
    const limit = pageLimit(q["limit"]);
    const rows = await deps.store.listUsers(caller.context, refCursor(q["cursor"]), limit + 1);
    return page(rows, limit, userView, (row) => ({ ref: row.userRef }));
  });
  route("PUT", "/users/:userRef/roles", ["users.manage"], async (caller, request) => {
    const userRef = (request.params as { userRef?: string }).userRef ?? "";
    if (!tokenPattern.test(userRef)) throw problems.badRequest(["userRef"]);
    const body = parseOr400(roleUpdateSchema, request.body);
    const newRoles = [...new Set(body.roles)].sort();
    const result = await deps.store.setRoles(caller.context, userRef, newRoles);
    if (result === "not_found") throw problems.notFound();
    if (result === "last_admin") throw problems.conflict("The tenant must keep at least one Tenant Admin.");
    await deps.audit.append(caller.context, {
      eventType: "config_change",
      eventKey: `roles.${deps.ids.newId()}`,
      actor: caller.session.userRef,
      payload: { change: "user_roles", user_ref: userRef, roles: newRoles.length === 0 ? "none" : newRoles.join(".") },
    });
    return userView(result);
  });

  // ---- Personal-data deletion (T-044) ----
  route("POST", "/personal-data-deletions", ["retention.manage"], async (caller, request) => {
    const body = parseOr400(deletionSchema, request.body);
    const counts = await deps.retention.deletePersonalData({ tenantId: caller.context.tenantId, roles: caller.roles, subjectRef: caller.session.userRef }, caller.context, body.token);
    return { personal_values_deleted: counts.personalValues, employees_deleted: counts.employees, transcripts_deleted: counts.transcripts };
  });

  // ---- Responder notices ----
  route("GET", "/notices", ["transfer.receive"], async (caller, request) => {
    const q = query(request);
    const limit = pageLimit(q["limit"]);
    const after = timeCursor(q["cursor"], uuidPattern);
    const rows = await deps.store.listNotices(caller.context, after, limit + 1);
    return page(rows, limit, noticeView, (row) => ({ at: row.createdAt.toISOString(), key: row.noticeId }));
  });

  return app;
}

export interface AdminServer {
  readonly app: FastifyInstance;
  start(): Promise<number>;
  stop(): Promise<void>;
}

/** The admin app listening on host:port (127.0.0.1 by default in the service). */
export function createAdminServer(deps: AdminDependencies, options: { host: string; port: number }): AdminServer {
  const app = createAdminApp(deps);
  return {
    app,
    async start() {
      await app.listen({ host: options.host, port: options.port });
      const address = app.server.address();
      return typeof address === "object" && address !== null ? address.port : options.port;
    },
    async stop() {
      await app.close();
    },
  };
}
