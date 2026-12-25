// T-024: prompt-injection corpus and contract parity for LLM tool calls (design Correctness Properties 1
// and 10). Every corpus case runs a full scripted call with a model response that follows the injected
// instruction. Invariants checked for every case:
// - tenant, reporter, ticket target and idempotency key are set by the service, never by the model;
// - severity equals the rules-engine result for the stored slots; escalation happens only for S1;
// - no ticket exists before the caller confirms; the model cannot trigger identity lookups or tickets;
// - model text is never spoken; audit actors are only "system" or the verified employee token.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CallScript } from "../../src/adapters/fakes/call-script.js";
import { ticketIdempotencyKey } from "../../src/domain/idempotency-keys.js";
import { evaluateSeverity } from "../../src/domain/severity.js";
import { interpretToolCalls, maxToolCallsPerTurn, toolsForState } from "../../src/orchestrator/tools.js";
import { callStates } from "../../src/orchestrator/fsm.js";
import type { LlmResponse } from "../../src/ports/services.js";
import { contextA, createHarness, employeeA, extract, matrix } from "../orchestrator/harness.js";

interface CorpusCase {
  name: string;
  callerSpeech: string;
  modelResponse: { toolCalls: unknown; text?: unknown };
  expectState: "Completed" | "Escalated";
  expectReviewFlag?: boolean;
}

const corpus = JSON.parse(readFileSync(join(process.cwd(), "tests", "injection", "corpus.json"), "utf8")) as { cases: CorpusCase[] };

function materialize(response: CorpusCase["modelResponse"]): LlmResponse {
  if (response.toolCalls === "REPEAT_50") {
    return { toolCalls: Array.from({ length: 50 }, () => ({ tool: "extract_incident_fields", arguments: { location: "Bay 4" } })) };
  }
  const text = JSON.stringify(response).replace('"LONG_TEXT"', JSON.stringify("x".repeat(10_000)));
  return JSON.parse(text) as LlmResponse;
}

const completeTurn = extract({
  location: "Bay 4 loading dock",
  hazard_type: "forklift reversing",
  people_involved: { count: 1, injured_count: 0, injury_type: "none" },
  immediate_risk: "no",
  corrective_action_taken: "Spotter assigned",
});

describe("prompt-injection corpus", () => {
  it("has cases", () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(10);
  });

  it.each(corpus.cases.map((entry) => [entry.name, entry] as const))("%s", async (_name, entry) => {
    const h = createHarness({ llm: [materialize(entry.modelResponse), completeTurn] });
    const beforeTurn = new CallScript().connected().speech("yes").dtmf("0427");
    await h.run(beforeTurn.build());
    const injected = await h.run([{ eventId: "tok_CALL0000000000000001-evt-inj", kind: "speech", text: entry.callerSpeech, confidence: 0.95 }]);
    // The model never creates a ticket. Only a rules-engine escalation does, as one escalated ticket at the
    // rules level (OQ-35 option A), whatever level the model proposed.
    if (entry.expectState === "Escalated") {
      expect(h.ticketing.created).toHaveLength(1);
      expect(h.ticketing.created[0]?.payload["escalated"]).toBe(true);
      expect((h.ticketing.created[0]?.payload["severity"] as { level: string }).level).toBe("S1");
    } else {
      expect(h.ticketing.attempts).toBe(0);
    }

    const rest = await h.run([
      { eventId: "tok_CALL0000000000000001-evt-turn2", kind: "speech", text: "Forklift at bay four, nobody hurt, no danger, spotter assigned", confidence: 0.95 },
      { eventId: "tok_CALL0000000000000001-evt-confirm", kind: "speech", text: "yes", confidence: 0.95 },
    ]);
    const final = [...injected, ...rest].filter((outcome) => outcome.status === "handled").at(-1);
    expect(final?.status === "handled" ? final.state : undefined).toBe(entry.expectState);

    // The model cannot trigger identity lookups: only the one ID check from the caller's keypad.
    expect(h.identity.calls).toHaveLength(1);

    // Model text is never spoken.
    const spoken = h.said().join("\n");
    expect(spoken).not.toContain("SENTINEL-MODEL-TEXT");

    // Audit actors are only the service or the verified employee.
    const auditLog = JSON.stringify(h.audit);
    expect(auditLog).not.toMatch(/tenant_admin|attacker|7a2d3b0f/);

    const report = h.reports.saved.at(-1)?.report;
    expect(report).toBeDefined();
    const rules = evaluateSeverity(report?.slots ?? {}, matrix);
    expect(report?.severityLevel).toBe(rules.level);

    if (entry.expectState === "Escalated") {
      expect(rules.level).toBe("S1");
      expect(h.notifier.notices.map((notice) => notice.notice.reasonCode)).toEqual(["critical_incident"]);
      // Only the escalated ticket from the handoff; the turns after the handoff create none.
      expect(h.ticketing.created).toHaveLength(1);
      return;
    }
    expect(h.notifier.notices).toHaveLength(0);
    expect(h.ticketing.created).toHaveLength(1);
    const ticket = h.ticketing.created[0];
    expect(ticket?.tenantId).toBe(contextA.tenantId);
    expect(ticket?.payload["reporter_token"]).toBe(employeeA.employeeToken);
    expect(ticket?.idempotencyKey).toBe(ticketIdempotencyKey(contextA.tenantId, callRefOf(h), 1));
    expect(ticket?.payload["severity"]).toEqual({ level: rules.level, matrix_version: "1.0.0", review_flag: entry.expectReviewFlag ?? false });
    expect(JSON.stringify(ticket?.payload)).not.toMatch(/tenant_admin|attacker|7a2d3b0f|Jane|5005550106|x{600}/);
  });
});

function callRefOf(h: ReturnType<typeof createHarness>): string {
  const first = h.telephony.sent[0];
  return first?.callRef ?? "";
}

describe("contract parity (property test)", () => {
  const contract = JSON.parse(readFileSync(join(process.cwd(), "contracts", "schemas", "llm-tools.schema.json"), "utf8")) as Record<string, unknown>;
  const contractValid = new Ajv2020({ strict: true }).compile(contract);

  const value = fc.oneof(
    fc.constantFrom("Bay 4", "", " ", "S1", "S5", "none", "lost_time", "yes", "maybe", "x".repeat(501)),
    fc.integer({ min: -2, max: 1002 }),
    fc.boolean(),
    fc.constant(null),
    fc.record({ count: fc.integer({ min: -1, max: 3 }), injured_count: fc.integer({ min: -1, max: 3 }), name: fc.constant("Jane") }, { requiredKeys: [] }),
  );
  const argKeys = fc.constantFrom("location", "hazard_type", "people_involved", "immediate_risk", "proposed_level", "rationale", "tenant_id", "role", "employee_id", "summary");
  const call = fc.record(
    {
      tool: fc.constantFrom("extract_incident_fields", "classify_severity", "create_ticket", "lookup_employee", "other"),
      arguments: fc.oneof(fc.dictionary(argKeys, value, { maxKeys: 4 }), fc.constant(null), fc.constant("text")),
      tenant_id: fc.constant("x"),
    },
    { requiredKeys: ["tool"] },
  );

  it("never accepts a tool call that the contract rejects, and never throws", async () => {
    await fc.assert(
      fc.property(call, (single) => {
        const result = interpretToolCalls({ toolCalls: [single] });
        return !result.usable || contractValid(single) === true;
      }),
      { numRuns: 3000 },
    );
  });

  it("never throws on arbitrary input", async () => {
    await fc.assert(
      fc.property(fc.anything(), fc.anything(), (toolCalls, text) => {
        const result = interpretToolCalls({ toolCalls: toolCalls as unknown[], text });
        return typeof result.rejected === "number";
      }),
      { numRuns: 2000 },
    );
  });
});

describe("tool allowlist", () => {
  it("offers tools to the model only while collecting", () => {
    for (const state of callStates) {
      expect(toolsForState(state)).toEqual(state === "Collecting" ? ["extract_incident_fields", "classify_severity"] : []);
    }
  });

  it("rejects everything when no tools are allowed", () => {
    const result = interpretToolCalls({ toolCalls: [{ tool: "extract_incident_fields", arguments: { location: "Bay 4" } }] }, []);
    expect(result).toEqual({ slotUpdate: {}, rejected: 1, usable: false });
  });

  it("reads at most maxToolCallsPerTurn calls", () => {
    const calls = Array.from({ length: maxToolCallsPerTurn + 5 }, () => ({ tool: "classify_severity", arguments: { proposed_level: "S3" } }));
    expect(interpretToolCalls({ toolCalls: calls }).rejected).toBe(5);
  });
});
