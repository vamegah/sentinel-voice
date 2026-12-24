// T-014: severity rules engine. Table-driven cases on the synthetic demo matrix, matrix validation, and
// property tests for design Correctness Property 1 (rules authority) and determinism.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decideSeverity,
  evaluateSeverity,
  parseSeverityMatrix,
  severityLevels,
  severityRank,
  type SeverityLevel,
} from "../../src/domain/severity.js";
import { injuryTypes, immediateRiskValues, type IncidentSlots } from "../../src/domain/slots.js";
import { ValidationError } from "../../src/errors/index.js";

const rawMatrix = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "matrix-demo.json"), "utf8")) as Record<string, unknown>;
const matrix = parseSeverityMatrix(rawMatrix);

const base: IncidentSlots = {
  location: "Bay 4",
  hazard_type: "forklift reversing",
  people_involved: { count: 1, injured_count: 0, injury_type: "none" },
  immediate_risk: "no",
  corrective_action_taken: "Banksman assigned",
};

describe("demo matrix", () => {
  it("is labeled synthetic", () => {
    expect(matrix.label).toMatch(/^SYNTHETIC DEMO MATRIX/);
  });

  it.each<[string, IncidentSlots, SeverityLevel, string[]]>([
    ["plain near-miss uses the default", base, "S4", []],
    ["lost-time injury is critical", { ...base, people_involved: { count: 1, injured_count: 1, injury_type: "lost_time" } }, "S1", ["demo-fatality-or-lost-time"]],
    ["immediate risk is critical", { ...base, immediate_risk: "yes" }, "S1", ["demo-immediate-risk"]],
    ["two injured is critical", { ...base, people_involved: { count: 3, injured_count: 2, injury_type: "first_aid" } }, "S1", ["demo-multiple-injured", "demo-first-aid"]],
    ["medical treatment is high", { ...base, people_involved: { count: 1, injured_count: 1, injury_type: "medical_treatment" } }, "S2", ["demo-medical-treatment"]],
    ["unknown injury is high", { ...base, people_involved: { count: 1, injury_type: "unknown" } }, "S2", ["demo-injury-unknown"]],
    ["regulated release is high", { ...base, regulatory_category: "Environmental  Release of diesel" }, "S2", ["demo-regulated-release"]],
    ["first aid is medium", { ...base, people_involved: { count: 1, injured_count: 1, injury_type: "first_aid" } }, "S3", ["demo-first-aid"]],
    ["high-hazard near-miss is medium", { ...base, hazard_type: "FALL FROM HEIGHT near open edge" }, "S3", ["demo-high-hazard-near-miss"]],
    ["the most severe matching rule wins", { ...base, hazard_type: "electrical", immediate_risk: "yes" }, "S1", ["demo-immediate-risk", "demo-high-hazard-near-miss"]],
    ["empty slots use the default", {}, "S4", []],
  ])("%s", (_name, slots, level, matched) => {
    const result = evaluateSeverity(slots, matrix);
    expect(result.level).toBe(level);
    expect(result.matchedRuleIds).toEqual(matched);
    expect(result.matrixVersion).toBe("1.0.0");
  });
});

describe("decideSeverity", () => {
  const critical: IncidentSlots = { ...base, immediate_risk: "yes" };

  it.each<[string, IncidentSlots, SeverityLevel | undefined, SeverityLevel, boolean]>([
    ["no proposal", base, undefined, "S4", false],
    ["proposal equal to rules", base, "S4", "S4", false],
    ["proposal lower than rules cannot lower the level", critical, "S4", "S1", false],
    ["proposal higher than rules sets the review flag only", base, "S1", "S4", true],
    ["proposal one step higher sets the review flag", base, "S3", "S4", true],
  ])("%s", (_name, slots, proposal, level, flag) => {
    const decision = decideSeverity(slots, matrix, proposal);
    expect(decision.level).toBe(level);
    expect(decision.reviewFlag).toBe(flag);
    expect(decision.proposedLevel).toBe(proposal);
  });
});

describe("matrix validation", () => {
  function pathsOf(raw: unknown): string[] {
    try {
      parseSeverityMatrix(raw);
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      return [...(error as ValidationError).paths];
    }
    throw new Error("expected parseSeverityMatrix to throw");
  }
  const rule = { id: "r-one", level: "S2", when: { immediate_risk: ["yes"] } };
  const valid = { matrix_version: "2.1.0", label: "test", default_level: "S4", rules: [rule] };

  it("accepts a minimal matrix", () => {
    expect(parseSeverityMatrix(valid).rules).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ["matrix_version", { ...valid, matrix_version: "v2" }],
    ["default_level", { ...valid, default_level: "S5" }],
    ["rules", { ...valid, rules: [] }],
    ["rules.1.id", { ...valid, rules: [rule, rule] }],
    ["rules.0.when", { ...valid, rules: [{ ...rule, when: {} }] }],
    ["rules.0.when", { ...valid, rules: [{ ...rule, when: { shift: ["night"] } }] }],
    ["rules.0.when.injury_type.0", { ...valid, rules: [{ ...rule, when: { injury_type: ["broken"] } }] }],
    ["rules.0.when.min_injured", { ...valid, rules: [{ ...rule, when: { min_injured: 0 } }] }],
    ["rules.0.level", { ...valid, rules: [{ ...rule, level: "critical" }] }],
    ["(root)", { ...valid, extra: true }],
  ])("rejects an invalid %s", (path, raw) => {
    expect(pathsOf(raw)).toEqual([path]);
  });
});

describe("properties", () => {
  const optional = <T>(arbitrary: fc.Arbitrary<T>) => fc.option(arbitrary, { nil: undefined });
  const slotsArbitrary: fc.Arbitrary<IncidentSlots> = fc
    .record({
      hazard_type: optional(fc.constantFrom("electrical fault", "slip", "Fall from height", "forklift", "chemical spill")),
      regulatory_category: optional(fc.constantFrom("environmental release", "none", "hazardous material storage")),
      immediate_risk: optional(fc.constantFrom(...immediateRiskValues)),
      people_involved: optional(
        fc.record(
          {
            count: fc.integer({ min: 0, max: 5 }),
            injured_count: fc.integer({ min: 0, max: 5 }),
            injury_type: fc.constantFrom(...injuryTypes),
          },
          { requiredKeys: ["count"] },
        ),
      ),
    })
    .map((record) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as IncidentSlots);
  const levelArbitrary = optional(fc.constantFrom(...severityLevels));

  it("the level is always the rules result, whatever the model proposes (Correctness Property 1)", async () => {
    await fc.assert(
      fc.property(slotsArbitrary, levelArbitrary, (slots, proposal) => {
        const decision = decideSeverity(slots, matrix, proposal);
        return decision.level === evaluateSeverity(slots, matrix).level;
      }),
      { numRuns: 2000 },
    );
  });

  it("the review flag is set exactly when the proposal is more severe than the rules", async () => {
    await fc.assert(
      fc.property(slotsArbitrary, levelArbitrary, (slots, proposal) => {
        const decision = decideSeverity(slots, matrix, proposal);
        const expected = proposal !== undefined && severityRank(proposal) < severityRank(decision.level);
        return decision.reviewFlag === expected;
      }),
      { numRuns: 2000 },
    );
  });

  it("is deterministic: the same input always gives the same result", async () => {
    await fc.assert(
      fc.property(slotsArbitrary, (slots) => JSON.stringify(evaluateSeverity(slots, matrix)) === JSON.stringify(evaluateSeverity(slots, matrix))),
      { numRuns: 500 },
    );
  });

  it("filling in more slots never makes the result less severe", async () => {
    await fc.assert(
      fc.property(slotsArbitrary, slotsArbitrary, (first, extra) => {
        const before = evaluateSeverity(first, matrix).level;
        const after = evaluateSeverity({ ...extra, ...first }, matrix).level;
        return severityRank(after) <= severityRank(before);
      }),
      { numRuns: 2000 },
    );
  });
});
