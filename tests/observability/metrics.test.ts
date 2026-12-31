// T-054: metrics (src/observability/metrics.ts, decision 0019). Scripted calls on fakes; the metrics are read
// through the Prometheus exporter's own serializer, so the tests check the exact text a scrape would return.
// Synthetic data only.
import { networkInterfaces } from "node:os";
import { metrics } from "@opentelemetry/api";
import { PrometheusExporter, PrometheusSerializer } from "@opentelemetry/exporter-prometheus";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { afterEach, describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { FakeAudit } from "../../src/adapters/fakes/services.js";
import { InMemorySessionStore, SessionBacking } from "../../src/adapters/session/in-memory.js";
import { AdmissionControl } from "../../src/abuse/admission.js";
import { createLogger } from "../../src/observability/log.js";
import { CallMetrics, exposedSeriesNames, metricNames, metricsPort, startMetricsExport } from "../../src/observability/metrics.js";
import { TicketRetryWorker } from "../../src/orchestrator/ticket-retry.js";
import { configA, contextA, createHarness, extract } from "../orchestrator/harness.js";

function meters() {
  const reader = new PrometheusExporter({ preventServerStart: true });
  const provider = new MeterProvider({ readers: [reader] });
  const callMetrics = new CallMetrics(provider.getMeter("test"));
  const scrape = async (): Promise<string> => {
    const { resourceMetrics } = await reader.collect();
    return new PrometheusSerializer(undefined, false, undefined, true, true).serialize(resourceMetrics);
  };
  return { callMetrics, scrape };
}

/** Value of one series line, e.g. value(text, 'sv_tickets_total{outcome="acked"'). */
function value(text: string, prefix: string): number | undefined {
  const line = text.split("\n").find((entry) => entry.startsWith(prefix));
  return line === undefined ? undefined : Number(line.slice(line.lastIndexOf(" ") + 1));
}

/** A fake monotonic clock: every reading moves 300 ms on. */
function steppingClock(stepMs = 300) {
  let now = 0;
  return () => (now += stepMs);
}

const firstTurn = extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
const secondTurn = extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" });
const happy = () =>
  new CallScript()
    .connected()
    .speech("yes")
    .dtmf("0427")
    .speech("It was at bay four, a forklift reversed. Jane Doe saw it, call her on +15005550106")
    .speech("Nobody was hurt, no danger now, we assigned a spotter")
    .speech("yes")
    .build();

describe("call metrics on scripted calls", () => {
  it("records turn latency per caller turn and the ticket outcome", async () => {
    const m = meters();
    const h = createHarness({ llm: [firstTurn, secondTurn], metrics: m.callMetrics, monotonicMs: steppingClock() });
    await h.run(happy());
    const text = await m.scrape();
    // Three final transcripts during collection and confirmation; each gets its first response 300 ms later.
    expect(value(text, `${metricNames.turnLatency}_count{tenant_ref="${contextA.tenantRef}"}`)).toBe(3);
    expect(value(text, `${metricNames.turnLatency}_sum{tenant_ref="${contextA.tenantRef}"}`)).toBeCloseTo(0.9, 6);
    expect(value(text, `${metricNames.turnLatency}_bucket{tenant_ref="${contextA.tenantRef}",le="0.25"}`)).toBe(0);
    expect(value(text, `${metricNames.turnLatency}_bucket{tenant_ref="${contextA.tenantRef}",le="0.5"}`)).toBe(3);
    expect(value(text, `${metricNames.tickets}{tenant_ref="${contextA.tenantRef}",outcome="acked",path="call"}`)).toBe(1);
    expect(text).toContain(`# TYPE ${metricNames.tickets} counter`);
    expect(text).toContain(`# TYPE ${metricNames.turnLatency} histogram`);
  });

  it("counts failed ID checks by reason, an unacknowledged ticket and a failed audit write", async () => {
    const m = meters();
    const h = createHarness({ metrics: m.callMetrics });
    await h.run(new CallScript().connected().dtmf("1").dtmf("9999").speech("no idea").dtmf("9999").build());
    let text = await m.scrape();
    expect(value(text, `${metricNames.authFailures}{tenant_ref="${contextA.tenantRef}",reason_code="not_matched"}`)).toBe(2);
    expect(value(text, `${metricNames.authFailures}{tenant_ref="${contextA.tenantRef}",reason_code="unrecognized"}`)).toBe(1);
    // The ID is now locked for 15 minutes: the next call's attempt is counted as locked.
    await h.run(new CallScript("tok_CALL0000000000000002").connected().dtmf("1").dtmf("9999").build(), "CALLDEMO0002");
    text = await m.scrape();
    expect(value(text, `${metricNames.authFailures}{tenant_ref="${contextA.tenantRef}",reason_code="locked"}`)).toBe(1);

    const m2 = meters();
    const h2 = createHarness({ llm: [firstTurn, secondTurn], metrics: m2.callMetrics });
    h2.ticketing.faults.plan("create", "timeout");
    await h2.run(happy());
    expect(value(await m2.scrape(), `${metricNames.tickets}{tenant_ref="${contextA.tenantRef}",outcome="not_acked",path="call"}`)).toBe(1);

    const m3 = meters();
    const h3 = createHarness({ llm: [firstTurn, secondTurn], metrics: m3.callMetrics });
    h3.audit.faults.plan("append", "error");
    await h3.run(happy());
    expect(value(await m3.scrape(), `${metricNames.auditWriteFailures}{tenant_ref="${contextA.tenantRef}"}`)).toBe(1);
  });

  it("counts retry worker outcomes and admission rejections", async () => {
    const m = meters();
    const h = createHarness({ llm: [firstTurn, secondTurn], metrics: m.callMetrics });
    h.ticketing.faults.plan("create", "timeout", "timeout");
    await h.run(happy());
    const worker = new TicketRetryWorker({
      tenants: () => Promise.resolve([{ context: contextA, config: configA }]),
      tickets: h.tickets,
      ticketing: h.ticketing,
      idempotency: h.deps.idempotency,
      audit: h.audit,
      notifier: h.notifier,
      clock: h.clock,
      logger: h.deps.logger,
      metrics: m.callMetrics,
    });
    h.clock.advance(30_000);
    await worker.runOnce();
    h.clock.advance(120_000);
    await worker.runOnce();
    let text = await m.scrape();
    expect(value(text, `${metricNames.ticketRetries}{tenant_ref="${contextA.tenantRef}",outcome="retrying"}`)).toBe(1);
    expect(value(text, `${metricNames.ticketRetries}{tenant_ref="${contextA.tenantRef}",outcome="acked"}`)).toBe(1);

    const admission = new AdmissionControl({
      sessions: new InMemorySessionStore(new SessionBacking(), h.clock),
      clock: h.clock,
      audit: new FakeAudit(),
      logger: createLogger({ level: "error", clock: h.clock, sink: () => undefined }),
      limits: { callerCallsPerHour: 1, maxConcurrentCalls: 3, maxCallSeconds: 300 },
      metrics: m.callMetrics,
    });
    expect(await admission.admit(contextA, configA, { callSid: "CALLDEMO0101", from: "+15005550106" })).toEqual({ admitted: true });
    expect(await admission.admit(contextA, configA, { callSid: "CALLDEMO0102", from: "+15005550106" })).toEqual({ admitted: false, reason: "caller_rate_limited" });
    text = await m.scrape();
    expect(value(text, `${metricNames.callsRejected}{tenant_ref="${contextA.tenantRef}",reason_code="caller_rate_limited"}`)).toBe(1);

    // F-04: the tenant hourly call cap has its own reason code.
    const capped = new AdmissionControl({
      sessions: new InMemorySessionStore(new SessionBacking(), h.clock),
      clock: h.clock,
      audit: new FakeAudit(),
      logger: createLogger({ level: "error", clock: h.clock, sink: () => undefined }),
      limits: { callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300, tenantCallsPerHour: 1 },
      metrics: m.callMetrics,
    });
    expect((await capped.admit(contextA, configA, { callSid: "CALLDEMO0103", from: "+15005550107" })).admitted).toBe(true);
    expect(await capped.admit(contextA, configA, { callSid: "CALLDEMO0104", from: "+15005550108" })).toEqual({ admitted: false, reason: "tenant_rate_limited" });
    text = await m.scrape();
    expect(value(text, `${metricNames.callsRejected}{tenant_ref="${contextA.tenantRef}",reason_code="tenant_rate_limited"}`)).toBe(1);
  });

  it("counts ID checks refused while the tenant is throttled (F-04)", async () => {
    const m = meters();
    const h = createHarness({ metrics: m.callMetrics, tenantFailedIdChecksPerHour: 1 });
    await h.run(new CallScript().connected().dtmf("1").dtmf("9999").dtmf("0427").build());
    const text = await m.scrape();
    expect(value(text, `${metricNames.authFailures}{tenant_ref="${contextA.tenantRef}",reason_code="not_matched"}`)).toBe(1);
    expect(value(text, `${metricNames.authFailures}{tenant_ref="${contextA.tenantRef}",reason_code="tenant_throttled"}`)).toBe(1);
  });

  it("records ticket acknowledgement delay once per ticket for SLO-2, during the call and from the retry worker", async () => {
    const delayLine = (le: string) => `${metricNames.ticketAckDelay}_bucket{tenant_ref="${contextA.tenantRef}",le="${le}"}`;
    const countLine = `${metricNames.ticketAckDelay}_count{tenant_ref="${contextA.tenantRef}"}`;

    // Acked during the call: stored and acknowledged at the same fake-clock instant.
    const inCall = meters();
    const first = createHarness({ llm: [firstTurn, secondTurn], metrics: inCall.callMetrics });
    await first.run(happy());
    let text = await inCall.scrape();
    expect(value(text, countLine)).toBe(1);
    expect(value(text, delayLine("1"))).toBe(1);
    expect(text).toContain(`# TYPE ${metricNames.ticketAckDelay} histogram`);

    // Timed out during the call and on the first retry, acked by the second retry 150 s after it was stored.
    const late = async (timeouts: number, advances: readonly number[]) => {
      const m = meters();
      const h = createHarness({ llm: [firstTurn, secondTurn], metrics: m.callMetrics });
      h.ticketing.faults.plan("create", ...Array<"timeout">(timeouts).fill("timeout"));
      await h.run(happy());
      const worker = new TicketRetryWorker({
        tenants: () => Promise.resolve([{ context: contextA, config: configA }]),
        tickets: h.tickets,
        ticketing: h.ticketing,
        idempotency: h.deps.idempotency,
        audit: h.audit,
        notifier: h.notifier,
        clock: h.clock,
        logger: h.deps.logger,
        metrics: m.callMetrics,
      });
      for (const ms of advances) {
        h.clock.advance(ms);
        await worker.runOnce();
      }
      return await m.scrape();
    };
    text = await late(2, [30_000, 120_000]);
    expect(value(text, countLine)).toBe(1);
    expect(value(text, `${metricNames.ticketAckDelay}_sum{tenant_ref="${contextA.tenantRef}"}`)).toBe(150);
    expect(value(text, delayLine("120"))).toBe(0);
    expect(value(text, delayLine("300"))).toBe(1);

    // Three timeouts: acked 630 s after it was stored, outside the 5-minute SLO-2 limit.
    text = await late(3, [30_000, 120_000, 480_000]);
    expect(value(text, countLine)).toBe(1);
    expect(value(text, delayLine("300"))).toBe(0);
    expect(value(text, delayLine("1800"))).toBe(1);
  });

  it("records no acknowledgement delay for a ticket that is never acked", async () => {
    const m = meters();
    const h = createHarness({ llm: [firstTurn, secondTurn], metrics: m.callMetrics });
    h.ticketing.faults.plan("create", "timeout");
    await h.run(happy());
    const text = await m.scrape();
    expect(value(text, `${metricNames.tickets}{tenant_ref="${contextA.tenantRef}",outcome="not_acked",path="call"}`)).toBe(1);
    expect(value(text, `${metricNames.ticketAckDelay}_count{tenant_ref="${contextA.tenantRef}"}`)).toBeUndefined();
  });

  it("reports active calls from the given count", async () => {
    const m = meters();
    let open = 2;
    m.callMetrics.observeActiveCalls(() => open);
    expect(value(await m.scrape(), `${metricNames.activeCalls} `)).toBe(2);
    open = 0;
    expect(value(await m.scrape(), `${metricNames.activeCalls} `)).toBe(0);
  });
});

describe("labels", () => {
  it("uses only the fixed label names and turns unknown values into other", async () => {
    const m = meters();
    m.callMetrics.callRejected("Jane Doe", "caller said +15005550106");
    m.callMetrics.ticket(contextA.tenantRef, "acked", "call");
    m.callMetrics.authFailed("tok_ok", "not_matched");
    const h = createHarness({ llm: [firstTurn, secondTurn], metrics: m.callMetrics, monotonicMs: steppingClock() });
    await h.run(happy());
    const text = await m.scrape();
    expect(value(text, `${metricNames.callsRejected}{tenant_ref="other",reason_code="other"}`)).toBe(1);
    expect(value(text, `${metricNames.authFailures}{tenant_ref="other",reason_code="not_matched"}`)).toBe(1);
    const labelNames = new Set([...text.matchAll(/[{,]([a-z_]+)="/g)].map((match) => match[1]));
    for (const name of labelNames) expect(["tenant_ref", "outcome", "path", "reason_code", "le"], String(name)).toContain(name);
    expect(text).not.toMatch(/Jane|5005550106|0427|forklift|Bay 4|CALLDEMO/i);
    // Every series in the output is a name the alert rules may use.
    const series = new Set(text.split("\n").filter((line) => line !== "" && !line.startsWith("#")).map((line) => line.split(/[{ ]/)[0]));
    for (const name of series) expect(exposedSeriesNames()).toContain(name);
  });
});

describe("scrape endpoint", () => {
  afterEach(() => {
    metrics.disable();
  });

  it("reads SENTINEL_METRICS_PORT strictly", () => {
    expect(metricsPort({})).toBeUndefined();
    expect(metricsPort({ SENTINEL_METRICS_PORT: " " })).toBeUndefined();
    expect(metricsPort({ SENTINEL_METRICS_PORT: "9464" })).toBe(9464);
    for (const bad of ["0", "65536", "abc", "-1", "94 64", "1e3"]) expect(() => metricsPort({ SENTINEL_METRICS_PORT: bad }), bad).toThrow(RangeError);
  });

  it("is off without the port, and serves /metrics on 127.0.0.1 only when it is set", async () => {
    expect(await startMetricsExport({})).toBeUndefined();
    const port = 20000 + Math.floor(Math.random() * 20000);
    const provider = await startMetricsExport({ SENTINEL_METRICS_PORT: String(port) });
    expect(provider).toBeDefined();
    try {
      new CallMetrics().ticket(contextA.tenantRef, "acked", "call");
      const response = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`${metricNames.tickets}{`);
      expect((await fetch(`http://127.0.0.1:${String(port)}/other`)).status).toBe(404);
      // Not reachable on another interface of this machine, if it has one.
      const external = Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry !== undefined && entry.family === "IPv4" && !entry.internal);
      if (external !== undefined) await expect(fetch(`http://${external.address}:${String(port)}/metrics`)).rejects.toThrow();
    } finally {
      await provider?.shutdown();
    }
  });
});
