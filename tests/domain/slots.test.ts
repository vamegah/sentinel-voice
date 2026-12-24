// T-013: slot schemas and validators. Rejects missing, out-of-range and extra fields, and is never
// looser than the extract_incident_fields contract. All text values are synthetic.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  finalizeSlots,
  isComplete,
  mergeSlots,
  missingSlots,
  requiredSlots,
  validateSlotUpdate,
  type IncidentSlots,
} from "../../src/domain/slots.js";
import { ValidationError } from "../../src/errors/index.js";

const complete = {
  location: "Level 3 scaffold, north stair",
  hazard_type: "fall from height",
  people_involved: { count: 1, injured_count: 0, injury_type: "none" },
  immediate_risk: "no",
  corrective_action_taken: "Area taped off",
} as const;

function pathsOf(raw: unknown): string[] {
  try {
    validateSlotUpdate(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return [...(error as ValidationError).paths];
  }
  throw new Error("expected validateSlotUpdate to throw");
}

describe("validateSlotUpdate", () => {
  it("accepts a full update and normalizes whitespace", () => {
    const update = validateSlotUpdate({ ...complete, location: "  Level 3\n scaffold,   north stair " });
    expect(update.location).toBe("Level 3 scaffold, north stair");
    expect(update.people_involved).toEqual({ count: 1, injured_count: 0, injury_type: "none" });
  });

  it("accepts an empty update (slots fill over several turns)", () => {
    expect(validateSlotUpdate({})).toEqual({});
  });

  it.each([
    ["tenant_id", { tenant_id: "x" }],
    ["people_involved", { people_involved: { count: 1, name: "x" } }],
  ])("rejects extra field %s", (path, raw) => {
    expect(pathsOf(raw)).toEqual([path === "tenant_id" ? "(root)" : path]);
  });

  it.each([
    ["location", { location: "" }],
    ["location", { location: "   " }],
    ["location", { location: "x".repeat(501) }],
    ["location", { location: `${"x ".repeat(250)} ` }],
    ["hazard_type", { hazard_type: 42 }],
    ["people_involved.count", { people_involved: { count: -1 } }],
    ["people_involved.count", { people_involved: { count: 1.5 } }],
    ["people_involved.count", { people_involved: { count: 1001 } }],
    ["people_involved.count", { people_involved: {} }],
    ["people_involved.injured_count", { people_involved: { count: 1, injured_count: 2 } }],
    ["people_involved.injury_type", { people_involved: { count: 2, injured_count: 1, injury_type: "none" } }],
    ["people_involved.injury_type", { people_involved: { count: 2, injured_count: 0, injury_type: "lost_time" } }],
    ["people_involved.injury_type", { people_involved: { count: 1, injury_type: "broken" } }],
    ["immediate_risk", { immediate_risk: "maybe" }],
  ])("rejects invalid %s", (path, raw) => {
    expect(pathsOf(raw)).toEqual([path]);
  });

  it("rejects non-objects", () => {
    expect(pathsOf(null)).toEqual(["(root)"]);
    expect(pathsOf("location")).toEqual(["(root)"]);
  });

  it("never puts input values into the error", () => {
    try {
      validateSlotUpdate({ location: "", hazard_type: "secret-hazard-text", extra: "secret-extra" });
    } catch (error) {
      expect((error as Error).message).not.toMatch(/secret-/);
    }
  });
});

describe("slot state", () => {
  it("merges updates, later values win, omitted fields stay", () => {
    let slots: IncidentSlots = {};
    slots = mergeSlots(slots, validateSlotUpdate({ location: "Bay 4" }));
    slots = mergeSlots(slots, validateSlotUpdate({ hazard_type: "forklift near-miss" }));
    slots = mergeSlots(slots, validateSlotUpdate({ location: "Bay 5" }));
    expect(slots).toEqual({ location: "Bay 5", hazard_type: "forklift near-miss" });
  });

  it("reports missing required slots in a fixed order", () => {
    expect(missingSlots({})).toEqual([...requiredSlots]);
    expect(missingSlots({ hazard_type: "x", location: "y" })).toEqual(["people_involved", "immediate_risk", "corrective_action_taken"]);
    expect(isComplete(validateSlotUpdate(complete))).toBe(true);
  });

  it("finalizes complete slots and names missing ones otherwise", () => {
    expect(finalizeSlots(validateSlotUpdate(complete)).hazard_type).toBe("fall from height");
    try {
      finalizeSlots({ location: "Bay 4" });
      throw new Error("expected finalizeSlots to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).paths).toEqual(["hazard_type", "people_involved", "immediate_risk", "corrective_action_taken"]);
    }
  });

  it("re-validates on finalize, so an unvalidated value cannot slip through", () => {
    const tampered = { ...complete, people_involved: { count: 1, injured_count: 5 } } as unknown as IncidentSlots;
    expect(() => finalizeSlots(tampered)).toThrow(ValidationError);
  });
});

describe("agreement with contracts/schemas/llm-tools.schema.json", () => {
  const schema = JSON.parse(readFileSync(join(process.cwd(), "contracts", "schemas", "llm-tools.schema.json"), "utf8")) as Record<string, unknown>;
  const ajv = new Ajv2020({ strict: true });
  ajv.addSchema(schema, "llm-tools");
  const contractValid = ajv.getSchema("llm-tools#/$defs/extractIncidentFieldsInput");
  if (contractValid === undefined) throw new Error("extractIncidentFieldsInput not found in contract");

  function domainValid(raw: unknown): boolean {
    try {
      validateSlotUpdate(raw);
      return true;
    } catch {
      return false;
    }
  }

  const fieldValue = fc.oneof(
    fc.constantFrom("Bay 4", " ", "", "x".repeat(501), "lost_time", "yes", "maybe"),
    fc.integer({ min: -2, max: 1002 }),
    fc.record({ count: fc.integer({ min: -1, max: 3 }), injured_count: fc.integer({ min: -1, max: 3 }) }, { requiredKeys: ["count"] }),
    fc.record({ count: fc.integer({ min: 0, max: 3 }), injury_type: fc.constantFrom("none", "lost_time", "broken") }),
    fc.constant(null),
  );
  const keys = fc.constantFrom(
    "location",
    "hazard_type",
    "severity_described",
    "people_involved",
    "immediate_risk",
    "corrective_action_taken",
    "regulatory_category",
    "tenant_id",
  );
  const candidate = fc.dictionary(keys, fieldValue, { maxKeys: 5 });

  it("never accepts anything the contract rejects (property test)", async () => {
    await fc.assert(
      fc.property(candidate, (raw) => !domainValid(raw) || contractValid(raw) === true),
      { numRuns: 2000 },
    );
  });

  it("accepts the complete sample that the contract accepts", () => {
    expect(contractValid(complete)).toBe(true);
    expect(domainValid(complete)).toBe(true);
  });
});
