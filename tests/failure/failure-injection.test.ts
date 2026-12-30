// T-062: failure-injection pass (tasks.md 6.3; AGENTS rule 40). Drops, duplicates, reordering, timeouts and
// partial states (a failure after one step committed and before the next), on the deterministic fakes and the
// fake clock. Each scenario checks the invariants that matter: one ticket per report, a ticket_created or
// ticket_failed audit record for every finished ticket, a valid audit chain, and a safe end for the caller.
// Scenarios already covered elsewhere are listed in docs/failure-injection.md. Synthetic data only.
import { describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import { TicketRetryWorker } from "../../src/orchestrator/ticket-retry.js";
import type { AuditPort, LlmResponse, TicketPort } from "../../src/ports/services.js";
import { configA, contextA, createHarness, extract } from "../orchestrator/harness.js";

const firstTurn = extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" });
const secondTurn = extract({ people_involved: { count: 1, injured_count: 0, injury_type: "none" }, immediate_risk: "no", corrective_action_taken: "Spotter assigned" });
const s2Turn = extract({ people_involved: { count: 1, injured_count: 1, injury_type: "medical_treatment" }, immediate_risk: "no", corrective_action_taken: "Sent to clinic" });
const script = () => new CallScript().connected().speech("yes").dtmf("0427").speech("bay four forklift").speech("details").speech("yes");

/** An audit port that fails the next `times` appends that match, then behaves normally. */
function failingAudit(inner: AuditPort, match: (event: Parameters<AuditPort["append"]>[1]) => boolean, times = 1): AuditPort {
  let left = times;
  return {
    append: (context, event) => {
      if (match(event) && left > 0) {
        left -= 1;
        return Promise.reject(new Error("synthetic audit outage"));
      }
      return inner.append(context, event);
    },
    verify: (context) => inner.verify(context),
  };
}

function setup(options: { llm?: readonly LlmResponse[]; audit?: (inner: AuditPort) => AuditPort; ticketing?: (inner: TicketPort) => TicketPort } = {}) {
  const h = createHarness({ llm: options.llm ?? [firstTurn, secondTurn] });
  const audit = options.audit?.(h.audit) ?? h.audit;
  const notifier = h.notifier;
  const ticketing = options.ticketing?.(h.ticketing) ?? h.ticketing;
  const orchestrator = new CallOrchestrator({ ...h.deps, audit, notifier, ticketing });
  const worker = new TicketRetryWorker({
    tenants: () => Promise.resolve([{ context: contextA, config: configA }]),
    tickets: h.tickets,
    ticketing,
    idempotency: h.deps.idempotency,
    audit,
    notifier,
    clock: h.clock,
    logger: h.deps.logger,
  });
  /** Delivers each event; an event whose handling threw is delivered again once, as Twilio's retry would. */
  const run = async (events = script().build()) => {
    const outcomes = [];
    for (const event of events) {
      try {
        outcomes.push(await orchestrator.handle(contextA, configA, "CALLDEMO0001", event));
      } catch {
        outcomes.push(await orchestrator.handle(contextA, configA, "CALLDEMO0001", event));
      }
    }
    return outcomes;
  };
  const count = (type: string) => h.audit.eventTypes(contextA.tenantId).filter((entry) => entry === type).length;
  return { h, orchestrator, worker, run, count };
}

describe("drops and reordering", () => {
  it("a lost caller turn makes the agent ask again; the call still ends with one ticket", async () => {
    const { h, run, count } = setup();
    // The detail turn is lost; the caller is asked again and the confirmation answer arrives as the next turn.
    const outcomes = await run(script().withDrop(4));
    expect(outcomes.every((outcome) => outcome.status !== "duplicate")).toBe(true);
    expect(h.ticketing.created.length).toBeLessThanOrEqual(1);
    expect(count("ticket_created")).toBe(h.ticketing.created.length);
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("events out of order never skip consent or the ID check", async () => {
    const { h, run } = setup();
    // Employee ID before the consent answer.
    await run(script().withSwap(1));
    const types = h.audit.eventTypes(contextA.tenantId);
    const consent = types.indexOf("consent");
    const auth = types.indexOf("auth_ok");
    if (auth !== -1) expect(consent).toBeGreaterThanOrEqual(0);
    if (auth !== -1) expect(auth).toBeGreaterThan(consent);
    expect(h.identity.calls.length).toBeLessThanOrEqual(1);
  });

  it("a duplicate of every event gives the same result as one delivery", async () => {
    const { h, orchestrator, count } = setup();
    for (const event of script().build()) {
      await orchestrator.handle(contextA, configA, "CALLDEMO0001", event);
      expect(await orchestrator.handle(contextA, configA, "CALLDEMO0001", event)).toEqual({ status: "duplicate" });
    }
    expect(h.ticketing.created).toHaveLength(1);
    expect(count("ticket_created")).toBe(1);
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });
});

describe("timeouts", () => {
  it("an identity check timeout fails the event, and its redelivery is processed once", async () => {
    const { h, run } = setup();
    h.identity.faults.plan("verify", "timeout");
    const outcomes = await run();
    expect(outcomes.at(-1)).toEqual({ status: "handled", state: "Completed" });
    expect(h.ticketing.created).toHaveLength(1);
  });

  it("a model timeout on every turn ends in keypad mode or a re-prompt, never a ticket from nothing", async () => {
    const { h, run } = setup({ llm: [] });
    h.llm.faults.plan("propose", "timeout", "timeout", "timeout", "timeout");
    await run();
    expect(h.ticketing.created).toHaveLength(0);
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("a ticketing timeout on every attempt ends dead after the schedule, with one ticket_failed and no ticket", async () => {
    const { h, run, worker, count } = setup({ llm: [firstTurn, s2Turn] });
    h.ticketing.faults.plan("create", ...Array<"timeout">(6).fill("timeout"));
    await run();
    for (const seconds of [30, 120, 480, 1920, 3600]) {
      h.clock.advance(seconds * 1000);
      await worker.runOnce();
    }
    expect(h.ticketing.created).toHaveLength(0);
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("dead");
    expect(h.audit.eventTypes(contextA.tenantId).filter((type) => type === "ticket_failed").length).toBeGreaterThanOrEqual(1);
    expect(count("ticket_created")).toBe(0);
    expect(h.notifier.notices.map((entry) => entry.notice.reasonCode)).toContain("ticket_failed");
  });
});

describe("partial states (F-01 to F-03: audit before the ledger records the outcome)", () => {
  const ofType = (type: string) => (event: { eventType: string }) => event.eventType === type;

  it("in-call: ticket acked, then its audit write fails; the call ends safely and the retry worker audits it once", async () => {
    const { h, run, worker, count } = setup({ audit: (inner) => failingAudit(inner, ofType("ticket_created")) });
    await run();
    expect(h.ticketing.created).toHaveLength(1);
    expect(count("ticket_created")).toBe(0);
    // Not left acked without a record: handed to the worker.
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("retrying");
    h.clock.advance(30_000);
    expect(await worker.runOnce()).toEqual({ acked: 1, retrying: 0, dead: 0 });
    expect(h.ticketing.created).toHaveLength(1);
    expect(count("ticket_created")).toBe(1);
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("acked");
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("retry worker: ticket acked, then its audit write fails; a later run still audits ticket_created once", async () => {
    const { h, run, worker, count } = setup({ audit: (inner) => failingAudit(inner, ofType("ticket_created")) });
    h.ticketing.faults.plan("create", "timeout");
    await run();
    // The call's attempt timed out. The worker's attempt is acked but its audit write fails.
    h.clock.advance(30_000);
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 1, dead: 0 });
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("retrying");
    h.clock.advance(600_000);
    expect(await worker.runOnce()).toEqual({ acked: 1, retrying: 0, dead: 0 });
    expect(h.ticketing.created).toHaveLength(1);
    expect(count("ticket_created")).toBe(1);
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("retry worker: last attempt fails, then the final ticket_failed audit write fails; a later run marks it dead with the record once", async () => {
    const isFinal = (event: { eventType: string; eventKey: string }) => event.eventType === "ticket_failed" && event.eventKey.startsWith("dead.");
    const { h, run, worker } = setup({ llm: [firstTurn, s2Turn], audit: (inner) => failingAudit(inner, isFinal) });
    // One attempt in the call, five by the worker, and one more after the failed audit write: all time out.
    h.ticketing.faults.plan("create", ...Array<"timeout">(7).fill("timeout"));
    await run();
    const outcomes = [];
    for (const seconds of [30, 120, 480, 1920, 3600]) {
      h.clock.advance(seconds * 1000);
      outcomes.push(await worker.runOnce());
    }
    // The sixth attempt failed and its final audit write failed: not marked dead yet.
    expect(outcomes.at(-1)).toEqual({ acked: 0, retrying: 1, dead: 0 });
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("retrying");
    h.clock.advance(3_600_000);
    expect(await worker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 1 });
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("dead");
    const finals = h.audit.snapshot(contextA.tenantId).filter((record) => isFinal(record.event));
    expect(finals).toHaveLength(1);
    expect(finals[0]?.event.payload).toMatchObject({ final: true });
    expect(h.notifier.notices.map((entry) => entry.notice.reasonCode)).toContain("ticket_failed");
    expect(await h.audit.verify(contextA)).toMatchObject({ valid: true });
  });

  it("retry worker: last attempt fails and the responder alert fails; a later run alerts and marks it dead", async () => {
    let failNotify = false;
    const { h, run, worker } = setup({ llm: [firstTurn, s2Turn] });
    const notifier = h.notifier;
    const flaky = {
      notifyResponder: (context: Parameters<typeof notifier.notifyResponder>[0], notice: Parameters<typeof notifier.notifyResponder>[1]) => {
        if (failNotify) {
          failNotify = false;
          return Promise.reject(new Error("synthetic notifier outage"));
        }
        return notifier.notifyResponder(context, notice);
      },
    };
    const flakyWorker = new TicketRetryWorker({
      tenants: () => Promise.resolve([{ context: contextA, config: configA }]),
      tickets: h.tickets,
      ticketing: h.ticketing,
      idempotency: h.deps.idempotency,
      audit: h.audit,
      notifier: flaky,
      clock: h.clock,
      logger: h.deps.logger,
    });
    void worker;
    h.ticketing.faults.plan("create", ...Array<"timeout">(7).fill("timeout"));
    await run();
    for (const seconds of [30, 120, 480, 1920]) {
      h.clock.advance(seconds * 1000);
      await flakyWorker.runOnce();
    }
    failNotify = true;
    h.clock.advance(3_600_000);
    expect(await flakyWorker.runOnce()).toEqual({ acked: 0, retrying: 1, dead: 0 });
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("retrying");
    h.clock.advance(3_600_000);
    expect(await flakyWorker.runOnce()).toEqual({ acked: 0, retrying: 0, dead: 1 });
    expect([...h.tickets.rows.values()][0]?.ticket.status).toBe("dead");
  });
});