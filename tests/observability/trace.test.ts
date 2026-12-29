// T-053: lifecycle spans (src/observability/trace.ts, decision 0018). Scripted calls on fakes with an in-memory
// span exporter: one span per stage, one trace per call, parents, error status on failure paths, and no personal
// data in any attribute. Synthetic data only.
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { SessionBacking } from "../../src/adapters/session/in-memory.js";
import { ExternalTimeoutError } from "../../src/errors/index.js";
import { CallTracing, allowedSpanAttributes, spanAttributes, spanNames, startTraceExport } from "../../src/observability/trace.js";
import { configA, contextA, createHarness, extract } from "../orchestrator/harness.js";

function tracing() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  return { exporter, provider, tracing: new CallTracing(provider.getTracer("test")) };
}

const firstTurn = extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
const secondTurn = extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" });
const happy = () =>
  new CallScript()
    .connected()
    .speech("yes")
    .dtmf("0427")
    .speech("It was at bay four, a forklift reversed without a spotter. Jane Doe saw it, call her on +15005550106 or jane@example.com")
    .speech("Nobody was hurt, no danger now, we assigned a spotter")
    .speech("yes")
    .build();

const byName = (spans: readonly ReadableSpan[], name: string) => spans.filter((span) => span.name === name);
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

describe("lifecycle spans on a scripted call", () => {
  it("records every stage once per occurrence, all in one trace, with stage spans under the event span", async () => {
    const t = tracing();
    const h = createHarness({ llm: [firstTurn, secondTurn], tracing: t.tracing });
    await h.run(happy());
    const spans = t.exporter.getFinishedSpans();
    for (const stage of ["inbound", "consent", "auth", "turn", "extraction", "rules", "ticket", "audit_write"] as const) {
      expect(byName(spans, spanNames[stage]).length, stage).toBeGreaterThan(0);
    }
    expect(byName(spans, spanNames.inbound)).toHaveLength(6);
    expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(1);
    expect(spans.every((span) => span.ended)).toBe(true);

    const ids = new Set(spans.map((span) => span.spanContext().spanId));
    const inboundIds = new Set(byName(spans, spanNames.inbound).map((span) => span.spanContext().spanId));
    // Event spans hang off the call's derived parent, which is not exported; every other span has an exported parent.
    const roots = new Set(byName(spans, spanNames.inbound).map(parentOf));
    expect(roots.size).toBe(1);
    expect([...roots][0]).toBeDefined();
    expect(ids.has([...roots][0] ?? "")).toBe(false);
    for (const span of spans.filter((s) => s.name !== spanNames.inbound)) expect(ids.has(parentOf(span) ?? ""), span.name).toBe(true);
    // Nesting: model call and rules inside the caller turn; the ticket's audit write inside the ticket.
    const turnIds = new Set(byName(spans, spanNames.turn).map((span) => span.spanContext().spanId));
    for (const span of [...byName(spans, spanNames.extraction), ...byName(spans, spanNames.rules)]) expect(turnIds.has(parentOf(span) ?? "")).toBe(true);
    const ticket = byName(spans, spanNames.ticket)[0];
    const ticketAudit = byName(spans, spanNames.audit_write).find((span) => span.attributes["sv.audit_event"] === "ticket_created");
    expect(parentOf(ticketAudit as ReadableSpan)).toBe(ticket?.spanContext().spanId);
    for (const stage of ["consent", "auth"] as const) for (const span of byName(spans, spanNames[stage])) expect(inboundIds.has(parentOf(span) ?? "")).toBe(true);

    expect(byName(spans, spanNames.consent)[0]?.attributes).toMatchObject({ "sv.outcome": "yes" });
    expect(byName(spans, spanNames.auth)[0]?.attributes).toMatchObject({ "sv.outcome": "matched" });
    expect(ticket?.attributes).toMatchObject({ "sv.outcome": "acked", "sv.escalated": false, "sv.severity_level": "S4" });
    expect(byName(spans, spanNames.rules).at(-1)?.attributes).toMatchObject({ "sv.severity_level": "S4", "sv.matrix_version": "1.0.0", "sv.review_flag": false, "sv.critical": false });
    expect(byName(spans, spanNames.inbound).at(-1)?.attributes).toMatchObject({ "sv.outcome": "handled", "sv.to_state": "Completed", "sv.event_kind": "speech" });
    expect(spans.every((span) => span.status.code !== SpanStatusCode.ERROR)).toBe(true);
  });

  it("keeps personal data out of every span: only allowlisted sv.* attributes, no caller words, numbers or IDs", async () => {
    const t = tracing();
    const h = createHarness({ llm: [firstTurn, secondTurn], tracing: t.tracing });
    await h.run(happy());
    const spans = t.exporter.getFinishedSpans();
    const names = new Set(allowedSpanAttributes.map((name) => `sv.${name}`));
    for (const span of spans) for (const key of Object.keys(span.attributes)) expect(names.has(key), key).toBe(true);
    const dump = JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events, status: span.status })));
    expect(dump).not.toMatch(/Jane|5005550106|jane@example|0427|forklift|Bay 4|Spotter/i);
  });

  it("puts a critical call's handoff and escalated ticket in the trace", async () => {
    const t = tracing();
    const critical = extract({ location: "Tank farm", hazard_type: "chemical leak", immediate_risk: "yes" });
    const h = createHarness({ llm: [critical], tracing: t.tracing });
    await h.run(new CallScript().connected().dtmf("1").dtmf("0427").speech("there is a chemical leak at the tank farm right now").build());
    const spans = t.exporter.getFinishedSpans();
    const handoff = byName(spans, spanNames.handoff);
    expect(handoff).toHaveLength(1);
    expect(handoff[0]?.attributes).toMatchObject({ "sv.reason_code": "critical_incident", "sv.outcome": "handoff_started", "sv.severity_level": "S1" });
    const ticket = byName(spans, spanNames.ticket)[0];
    expect(parentOf(ticket as ReadableSpan)).toBe(handoff[0]?.spanContext().spanId);
    expect(ticket?.attributes).toMatchObject({ "sv.escalated": true });
  });

  it("ends failure spans with status ERROR and an error code, while the call recovers", async () => {
    const t = tracing();
    const h = createHarness({ llm: [firstTurn], tracing: t.tracing });
    h.llm.faults.plan("propose", "timeout");
    const outcomes = await h.run(new CallScript().connected().dtmf("1").dtmf("0427").speech("a forklift reversed at bay four").build());
    expect(outcomes.at(-1)).toEqual({ status: "handled", state: "Collecting" });
    const extraction = byName(t.exporter.getFinishedSpans(), spanNames.extraction)[0];
    expect(extraction?.status.code).toBe(SpanStatusCode.ERROR);
    expect(extraction?.attributes["sv.error_name"]).toBe(ExternalTimeoutError.name);
    expect(String(extraction?.attributes["sv.error_code"])).toMatch(/^SV-/);
    expect(extraction?.status.message).toBeUndefined();

    const t2 = tracing();
    const h2 = createHarness({ llm: [firstTurn, secondTurn], tracing: t2.tracing });
    h2.ticketing.faults.plan("create", "timeout");
    await h2.run(happy());
    const ticket = byName(t2.exporter.getFinishedSpans(), spanNames.ticket)[0];
    expect(ticket?.status.code).toBe(SpanStatusCode.ERROR);
    expect(ticket?.attributes["sv.outcome"]).toBe("not_acked");

    const t3 = tracing();
    const h3 = createHarness({ llm: [firstTurn, secondTurn], tracing: t3.tracing });
    h3.audit.faults.plan("append", "error");
    await h3.run(happy());
    const audit = byName(t3.exporter.getFinishedSpans(), spanNames.audit_write)[0];
    expect(audit?.status.code).toBe(SpanStatusCode.ERROR);
    expect(t3.exporter.getFinishedSpans().every((span) => span.ended)).toBe(true);
  });

  it("gives each call its own trace, and the same trace when a call continues on another instance", async () => {
    const t = tracing();
    // Two orchestrators sharing one session store stand for two instances (D-16).
    const backing = new SessionBacking();
    const first = createHarness({ backing, tracing: t.tracing });
    const second = createHarness({ backing, tracing: t.tracing, clock: first.clock });
    const [connected, consent] = new CallScript().connected().dtmf("1").build();
    if (connected === undefined || consent === undefined) throw new Error("script too short");
    await first.orchestrator.handle(contextA, configA, "CALLDEMO0001", connected);
    expect(await second.orchestrator.handle(contextA, configA, "CALLDEMO0001", consent)).toEqual({ status: "handled", state: "Authenticating" });
    await first.run(new CallScript("tok_CALL0000000000000009").connected().build(), "CALLDEMO0009");
    const traces = new Map<string, Set<string>>();
    for (const span of byName(t.exporter.getFinishedSpans(), spanNames.inbound)) {
      const ref = String(span.attributes["sv.call_ref"]);
      traces.set(ref, (traces.get(ref) ?? new Set()).add(span.spanContext().traceId));
    }
    expect(traces.size).toBe(2);
    for (const ids of traces.values()) expect(ids.size).toBe(1);
    const [a, b] = [...traces.values()].map((ids) => [...ids][0]);
    expect(a).not.toBe(b);
  });
});

describe("span attributes", () => {
  it("drops names off the allowlist and non-scalar values, and prefixes the rest", () => {
    expect(spanAttributes({ outcome: "acked", attempt: 2, critical: true, transcript: "hello", state: { a: 1 }, count: Number.NaN })).toEqual({
      "sv.outcome": "acked",
      "sv.attempt": 2,
      "sv.critical": true,
    });
  });

  it("never lets an email, phone number, 4-digit ID or prose through an allowed attribute (property test)", async () => {
    const secret = fc.oneof(
      fc.constantFrom("jane@example.com", "+15005550106", "0427", "call me at 555 010 0199"),
      fc.integer({ min: 1000, max: 9999 }).map(String),
    );
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...allowedSpanAttributes), fc.string({ maxLength: 20 }), secret, fc.string({ maxLength: 20 }), async (name, before, planted, after) => {
        // "|" keeps random digits from joining the planted value into a longer number, which is not personal data.
        const value = `${before}|${planted}|${after}`;
        const out = JSON.stringify(spanAttributes({ [name]: value }));
        expect(out).not.toContain(planted);
        await Promise.resolve();
      }),
      { numRuns: 2000 },
    );
  });
});

describe("export setup", () => {
  afterEach(() => {
    trace.disable();
  });

  it("records nothing without an OTLP endpoint, and registers an exporting provider when one is set", async () => {
    expect(startTraceExport({})).toBeUndefined();
    expect(startTraceExport({ OTEL_EXPORTER_OTLP_ENDPOINT: "  " })).toBeUndefined();
    const provider = startTraceExport({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces" });
    expect(provider).toBeDefined();
    await provider?.shutdown();
  });
});
