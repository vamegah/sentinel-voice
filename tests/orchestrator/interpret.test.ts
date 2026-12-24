// T-023: deterministic interpretation of yes/no answers and employee IDs, and LLM tool-call filtering.
import { describe, expect, it } from "vitest";
import { extractEmployeeId, interpretYesNo } from "../../src/orchestrator/interpret.js";
import { interpretToolCalls } from "../../src/orchestrator/tools.js";

describe("interpretYesNo", () => {
  it.each([
    ["yes", "yes"],
    ["Yes.", "yes"],
    ["yeah", "yes"],
    ["that's right", "yes"],
    ["yes please", "yes"],
    ["no", "no"],
    ["Nope!", "no"],
    ["no thanks", "no"],
    ["yes but actually no", "unclear"],
    ["what is this", "unclear"],
    ["", "unclear"],
  ])("speech %j is %s", (text, expected) => {
    expect(interpretYesNo({ kind: "speech", text })).toBe(expected);
  });

  it.each([
    ["1", "yes"],
    ["2", "no"],
    ["3", "unclear"],
    ["11", "unclear"],
  ])("DTMF %s is %s", (digits, expected) => {
    expect(interpretYesNo({ kind: "dtmf", digits })).toBe(expected);
  });
});

describe("extractEmployeeId", () => {
  it.each([
    [{ kind: "dtmf", digits: "0427" }, "0427"],
    [{ kind: "dtmf", digits: "0427#" }, "0427"],
    [{ kind: "dtmf", digits: "427" }, undefined],
    [{ kind: "speech", text: "my ID is 0427" }, "0427"],
    [{ kind: "speech", text: "zero four two seven" }, "0427"],
    [{ kind: "speech", text: "oh four, two, seven" }, "0427"],
    [{ kind: "speech", text: "zero four two" }, undefined],
    [{ kind: "speech", text: "0427 and 5" }, undefined],
    [{ kind: "speech", text: "I do not know it" }, undefined],
  ] as const)("%j gives %s", (input, expected) => {
    expect(extractEmployeeId(input)).toBe(expected);
  });
});

describe("interpretToolCalls", () => {
  it("uses valid allowed calls and counts the rest as rejected", () => {
    const result = interpretToolCalls({
      toolCalls: [
        { tool: "extract_incident_fields", arguments: { location: "Bay 4" } },
        { tool: "classify_severity", arguments: { proposed_level: "S2", rationale: "medical treatment" } },
        { tool: "create_ticket", arguments: {} },
        { tool: "extract_incident_fields", arguments: { location: "Bay 4" }, tenant_id: "x" },
        { tool: "classify_severity", arguments: { proposed_level: "S0" } },
        "not an object",
      ],
    });
    expect(result).toEqual({ slotUpdate: { location: "Bay 4" }, proposedLevel: "S2", rejected: 4, usable: true });
  });

  it("is not usable when nothing valid comes back", () => {
    expect(interpretToolCalls({ toolCalls: [] })).toEqual({ slotUpdate: {}, rejected: 0, usable: false });
    expect(interpretToolCalls({ toolCalls: "nope" as unknown as unknown[] }).usable).toBe(false);
  });

  it("caps the number of calls it will look at", () => {
    const calls = Array.from({ length: 20 }, () => ({ tool: "extract_incident_fields", arguments: { location: "Bay 4" } }));
    expect(interpretToolCalls({ toolCalls: calls }).rejected).toBe(12);
  });
});
