// T-053 follow-up: spans outside calls (decision 0018). The retry worker writes one span per attempt, all attempts
// of a ticket in one trace; the admin API writes one span per request with the route template, method, roles and
// status, and never the requested URL, query or cookie. Fakes and an in-memory span exporter; synthetic data only.
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { createAdminApp, ADMIN_PREFIX, type AdminDependencies } from "../../src/admin/server.js";
import { hashSessionId } from "../../src/admin/session.js";
import { createLogger } from "../../src/observability/log.js";
import { CallTracing, spanNames } from "../../src/observability/trace.js";
import type { ResolvedSession } from "../../src/persistence/admin.js";
import { TicketRetryWorker } from "../../src/orchestrator/ticket-retry.js";
import { configA, contextA, createHarness, extract } from "../orchestrator/harness.js";

function tracing() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  return { exporter, tracing: new CallTracing(provider.getTracer("test")) };
}

const named = (spans: readonly ReadableSpan[], name: string) => spans.filter((span) => span.name === name);
const allValues = (spans: readonly ReadableSpan[]) => JSON.stringify(spans.map((span) => span.attributes));

describe("retry worker spans", () => {
  const firstTurn = extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
  const secondTurn = extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" });
  const script = () => new CallScript().connected().speech("yes").dtmf("0427").speech("bay four forklift").speech("details").speech("yes").build();

  function setup() {
    const t = tracing();
    const h = createHarness({ llm: [firstTurn, secondTurn] });
    const worker = new TicketRetryWorker({
      tenants: () => Promise.resolve([{ context: contextA, config: configA }]),
      tickets: h.tickets,
      ticketing: h.ticketing,
      idempotency: h.deps.idempotency,
      audit: h.audit,
      notifier: h.notifier,
      clock: h.clock,
      logger: h.deps.logger,
      tracing: t.tracing,
    });
    return { t, h, worker };
  }

  it("records one span per attempt, failed then acked, in one trace per ticket", async () => {
    const { t, h, worker } = setup();
    h.ticketing.faults.plan("create", "timeout");
    h.ticketing.faults.plan("create", "timeout");
    for (const event of script()) await h.orchestrator.handle(contextA, configA, "CALLDEMO0001", event);
    h.clock.advance(30_000);
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 1, dead: 0 });
    h.clock.advance(120_000);
    expect(await worker.runOnce()).toEqual({ acked: 1, retrying: 0, dead: 0 });

    const spans = named(t.exporter.getFinishedSpans(), spanNames.ticket_retry);
    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.attributes["sv.attempt"])).toEqual([2, 3]);
    expect(spans.map((span) => span.attributes["sv.outcome"])).toEqual(["retrying", "acked"]);
    expect(spans.map((span) => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
    expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(1);
    expect(spans.every((span) => span.attributes["sv.tenant_ref"] === contextA.tenantRef)).toBe(true);
    // The ticket body (location, hazard) never reaches a span.
    expect(allValues(spans)).not.toMatch(/forklift|Bay 4|Spotter/i);
  });

  it("writes no span when nothing is due", async () => {
    const { t, worker } = setup();
    await worker.runOnce();
    expect(named(t.exporter.getFinishedSpans(), spanNames.ticket_retry)).toHaveLength(0);
  });
});

describe("admin API request spans", () => {
  const clock = new FakeClock();
  // 43 base64url characters, the session ID format; synthetic.
  const sessionId = "SyntheticSessionIdForSpanTest_0000000000001";
  const session: ResolvedSession = {
    tenantId: contextA.tenantId,
    tenantRef: contextA.tenantRef,
    region: contextA.region,
    config: {},
    userRef: "usr_synthetic01",
    csrfToken: "synthetic-csrf",
    createdAt: clock.now(),
    lastSeenAt: clock.now(),
    expiresAt: new Date(clock.now().getTime() + 3_600_000),
    roles: ["compliance_officer", "tenant_admin"],
  };

  let app: ReturnType<typeof createAdminApp> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  function build(failStore = false) {
    const t = tracing();
    const store = {
      resolveSession: (hash: string) => {
        if (failStore) return Promise.reject(new Error("synthetic store failure"));
        return Promise.resolve(hash === hashSessionId(sessionId) ? session : undefined);
      },
      touchSession: () => Promise.resolve(),
      deleteSession: () => Promise.resolve(),
    };
    const server = createAdminApp({
      store: store as unknown as AdminDependencies["store"],
      audit: {} as AdminDependencies["audit"],
      segments: {} as AdminDependencies["segments"],
      retention: {} as AdminDependencies["retention"],
      clock,
      ids: new SequentialIds(),
      logger: createLogger({ level: "error", clock, sink: () => undefined }),
      tracing: t.tracing,
    });
    app = server;
    return { ...t, server };
  }

  it("records route template, method, roles and status for a signed-in request", async () => {
    const t = build();
    const response = await t.server.inject({ method: "GET", url: `${ADMIN_PREFIX}/session?probe=jane@example.com`, headers: { cookie: `sv_session=${sessionId}` } });
    expect(response.statusCode).toBe(200);
    const [span] = named(t.exporter.getFinishedSpans(), spanNames.admin_request);
    expect(span?.attributes).toEqual({
      "sv.route": `${ADMIN_PREFIX}/session`,
      "sv.method": "GET",
      "sv.tenant_ref": contextA.tenantRef,
      "sv.roles": "compliance_officer,tenant_admin",
      "sv.status_code": 200,
    });
    expect(span?.status.code).toBe(SpanStatusCode.UNSET);
    expect(allValues(t.exporter.getFinishedSpans())).not.toMatch(/example\.com|probe|SyntheticSession/);
  });

  it("records the template, not the requested path, and a 401 without roles", async () => {
    const t = build();
    const response = await t.server.inject({ method: "GET", url: `${ADMIN_PREFIX}/tickets/00000000-0000-4000-8000-000000000123` });
    expect(response.statusCode).toBe(401);
    const [span] = named(t.exporter.getFinishedSpans(), spanNames.admin_request);
    expect(span?.attributes["sv.route"]).toBe(`${ADMIN_PREFIX}/tickets/:reportId`);
    expect(span?.attributes["sv.status_code"]).toBe(401);
    expect(span?.attributes["sv.roles"]).toBeUndefined();
    expect(allValues(span === undefined ? [] : [span])).not.toContain("000000000123");
  });

  it("marks an unmatched path and leaves it out of the span", async () => {
    const t = build();
    const response = await t.server.inject({ method: "GET", url: "/admin/api/v1/no-such-route/jane" });
    expect(response.statusCode).toBe(404);
    const [span] = named(t.exporter.getFinishedSpans(), spanNames.admin_request);
    expect(span?.attributes["sv.route"]).toBe("(unmatched)");
    expect(allValues(span === undefined ? [] : [span])).not.toContain("jane");
  });

  it("sets ERROR status on a 500", async () => {
    const t = build(true);
    const response = await t.server.inject({ method: "GET", url: `${ADMIN_PREFIX}/session`, headers: { cookie: `sv_session=${sessionId}` } });
    expect(response.statusCode).toBe(500);
    const [span] = named(t.exporter.getFinishedSpans(), spanNames.admin_request);
    expect(span?.attributes["sv.status_code"]).toBe(500);
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(allValues(span === undefined ? [] : [span])).not.toContain("synthetic store failure");
  });
});
