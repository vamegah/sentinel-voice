// T-015: escalation decision. S1 always escalates; the same input always gives the same output
// (design Correctness Property 2), end to end from slots through the rules engine.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decideEscalation, notifyResponderOnTicketFailure } from "../../src/domain/escalation.js";
import { decideSeverity, parseSeverityMatrix, severityLevels, type SeverityLevel } from "../../src/domain/severity.js";
import { immediateRiskValues, injuryTypes, type IncidentSlots } from "../../src/domain/slots.js";

const matrix = parseSeverityMatrix(JSON.parse(readFileSync(join(process.cwd(), "fixtures", "matrix-demo.json"), "utf8")));

describe("decideEscalation", () => {
  it.each<[SeverityLevel, boolean]>([
    ["S1", true],
    ["S2", false],
    ["S3", false],
    ["S4", false],
  ])("level %s escalates: %s", (level, escalate) => {
    const decision = decideEscalation(level);
    expect(decision.escalate).toBe(escalate);
    if (decision.escalate) expect(decision.reasonCode).toBe("critical_incident");
  });

  it("rejects an unknown level at runtime", () => {
    expect(() => decideEscalation("S0" as SeverityLevel)).toThrow(RangeError);
  });
});

describe("notifyResponderOnTicketFailure", () => {
  it.each<[SeverityLevel, boolean]>([
    ["S1", true],
    ["S2", true],
    ["S3", false],
    ["S4", false],
  ])("level %s notifies: %s", (level, notify) => {
    expect(notifyResponderOnTicketFailure(level)).toBe(notify);
  });
});

describe("properties (Correctness Property 2)", () => {
  const optional = <T>(arbitrary: fc.Arbitrary<T>) => fc.option(arbitrary, { nil: undefined });
  const slots: fc.Arbitrary<IncidentSlots> = fc
    .record({
      hazard_type: optional(fc.constantFrom("electrical", "slip", "forklift")),
      immediate_risk: optional(fc.constantFrom(...immediateRiskValues)),
      people_involved: optional(
        fc.record({ count: fc.integer({ min: 0, max: 4 }), injured_count: fc.integer({ min: 0, max: 4 }), injury_type: fc.constantFrom(...injuryTypes) }, { requiredKeys: ["count"] }),
      ),
    })
    .map((record) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as IncidentSlots);
  const proposal = fc.option(fc.constantFrom(...severityLevels), { nil: undefined });

  it("every S1 result escalates and nothing else does, whatever the model proposes", async () => {
    await fc.assert(
      fc.property(slots, proposal, (incident, proposed) => {
        const severity = decideSeverity(incident, matrix, proposed);
        return decideEscalation(severity.level).escalate === (severity.level === "S1");
      }),
      { numRuns: 2000 },
    );
  });

  it("the same slots and matrix version always give the same escalation decision", async () => {
    await fc.assert(
      fc.property(slots, proposal, proposal, (incident, first, second) => {
        const a = decideEscalation(decideSeverity(incident, matrix, first).level);
        const b = decideEscalation(decideSeverity(incident, matrix, second).level);
        return JSON.stringify(a) === JSON.stringify(b);
      }),
      { numRuns: 2000 },
    );
  });
});
