// T-042: durable ticket delivery. Acceptance: the same call retried gives one ticket; a timeout then a retry
// gives one. Runs the orchestrator and the retry worker on the deterministic fakes and the fake clock.
import { describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { ExternalTimeoutError } from "../../src/errors/index.js";
import { afterFailedAttempt, TICKET_MAX_ATTEMPTS } from "../../src/domain/ticket-retry.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import { TicketRetryWorker } from "../../src/orchestrator/ticket-retry.js";
import type { TicketPort } from "../../src/ports/services.js";
import { configA, contextA, createHarness, extract } from "./harness.js";

const firstTurn = extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
const secondTurn = extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" });
const s2Turn = extract({ people_involved: { count: 1, injured_count: 1, injury_type: "medical_treatment" }, immediate_risk: "no", corrective_action_taken: "Sent to clinic" });
const script = () => new CallScript().connected().speech("yes").dtmf("0427").speech("bay four forklift").speech("details").speech("yes");

function setup(llm = [firstTurn, secondTurn], ticketing?: TicketPort) {
  const h = createHarness({ llm });
  const orchestrator = ticketing === undefined ? h.orchestrator : new CallOrchestrator({ ...h.deps, ticketing });
  const worker = new TicketRetryWorker({
    tenants: () => Promise.resolve([{ context: contextA, config: configA }]),
    tickets: h.tickets,
    ticketing: ticketing ?? h.ticketing,
    idempotency: h.deps.idempotency,
    audit: h.audit,
    notifier: h.notifier,
    clock: h.clock,
    logger: h.deps.logger,
  });
  const run = async () => {
    for (const event of script().build()) await orchestrator.handle(contextA, configA, "CALLDEMO0001", event);
  };
  return { h, worker, run };
}

describe("retry schedule", () => {
  it("backs off 30 s, 2 min, 8 min, 32 min, 1 h, then gives up", () => {
    const delays = Array.from({ length: TICKET_MAX_ATTEMPTS }, (_, index) => afterFailedAttempt(index + 1));
    expect(delays).toEqual([
      { kind: "retry", afterSeconds: 30 },
      { kind: "retry", afterSeconds: 120 },
      { kind: "retry", afterSeconds: 480 },
      { kind: "retry", afterSeconds: 1920 },
      { kind: "retry", afterSeconds: 3600 },
      { kind: "dead" },
    ]);
    expect(() => afterFailedAttempt(0)).toThrow(RangeError);
  });
});

describe("ticket retry worker", () => {
  it("delivers a ticket that timed out during the call once it is due, exactly once", async () => {
    const { h, worker, run } = setup();
    h.ticketing.faults.plan("create", "timeout");
    await run();
    expect(h.ticketing.created).toHaveLength(0);
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 0 });
    h.clock.advance(30_000);
    expect(await worker.runOnce()).toEqual({ acked: 1, retrying: 0, dead: 0 });
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 0 });
    expect(h.ticketing.created).toHaveLength(1);
    expect(h.audit.eventTypes(contextA.tenantId).filter((type) => type === "ticket_created")).toHaveLength(1);
    expect(h.tickets.attempts.map((entry) => entry.outcome)).toEqual(["timeout", "acked"]);
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("gives one ticket when the receiver created it but the acknowledgement was lost", async () => {
    // The first call reaches the receiver, then times out before the answer arrives.
    let lose = true;
    const { h, worker, run } = setup(undefined, {
      create: async (context, payload, key) => {
        const result = await h.ticketing.create(context, payload, key);
        if (lose) {
          lose = false;
          throw new ExternalTimeoutError("ticketing", 5000);
        }
        return result;
      },
    });
    await run();
    h.clock.advance(30_000);
    await worker.runOnce();
    expect(h.ticketing.created).toHaveLength(1);
    expect(h.ticketing.attempts).toBe(2);
  });

  it("gives one ticket when the call's final event is delivered again", async () => {
    const { h, run } = setup();
    await run();
    await run();
    expect(h.ticketing.created).toHaveLength(1);
  });

  it("marks the ticket dead after the last attempt, audits it once and alerts the responder for S2", async () => {
    const { h, worker, run } = setup([firstTurn, s2Turn]);
    h.ticketing.faults.plan("create", ...Array.from({ length: TICKET_MAX_ATTEMPTS }, () => "error" as const));
    await run();
    const results = [];
    for (let attempt = 2; attempt <= TICKET_MAX_ATTEMPTS; attempt += 1) {
      h.clock.advance(3_600_000);
      results.push(await worker.runOnce());
    }
    expect(results.at(-1)).toEqual({ acked: 0, retrying: 0, dead: 1 });
    expect(h.tickets.attempts).toHaveLength(TICKET_MAX_ATTEMPTS);
    h.clock.advance(3_600_000);
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 0 });
    const types = h.audit.eventTypes(contextA.tenantId);
    expect(types.filter((type) => type === "ticket_failed")).toHaveLength(2);
    // One alert from the call (S2 ticket failure) and none extra at dead: one notice per report and reason.
    expect(h.notifier.notices.map((entry) => entry.notice.reasonCode)).toEqual(["ticket_failed", "ticket_failed"]);
    expect(h.ticketing.created).toHaveLength(0);
  });

  it("does not hand a claimed ticket to a second worker while the lease lasts", async () => {
    const { h, worker, run } = setup();
    h.ticketing.faults.plan("create", "timeout");
    await run();
    h.clock.advance(30_000);
    const claimed = await h.tickets.claimDue(contextA, h.clock.now(), 10, 120);
    expect(claimed).toHaveLength(1);
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 0 });
    h.clock.advance(121_000);
    expect(await worker.runOnce()).toEqual({ acked: 1, retrying: 0, dead: 0 });
  });

  it("keeps report text out of the log", async () => {
    const { h, worker, run } = setup();
    h.ticketing.faults.plan("create", "timeout");
    await run();
    h.clock.advance(30_000);
    await worker.runOnce();
    expect(h.logLines.join("\n")).not.toMatch(/Bay 4|forklift/);
  });
});
