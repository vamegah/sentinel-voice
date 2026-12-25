// T-035 unit tests: keypad entry assembly and the unclear-speech rule.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { initialCallState, type CallState } from "../../src/orchestrator/fsm.js";
import { isUnclearSpeech } from "../../src/orchestrator/interpret.js";
import { expectationFor, immediateRiskFromKey, peopleCountFromKeys, pressKey, type KeypadExpectation } from "../../src/orchestrator/keypad.js";

const state = (overrides: Partial<CallState>): CallState => ({ ...initialCallState, ...overrides });
const id: KeypadExpectation = { kind: "digits", length: 4 };

function typeKeys(keys: string, expectation: KeypadExpectation): { entry?: string; buffer: string } {
  let buffer = "";
  for (const key of keys) {
    const result = pressKey(buffer, key, expectation);
    buffer = result.buffer;
    if (result.status === "complete") return { entry: result.entry, buffer };
  }
  return { buffer };
}

describe("keypad expectation", () => {
  it.each([
    ["ConsentPending", "speech", {}, { kind: "single" }],
    ["Confirming", "speech", {}, { kind: "single" }],
    ["Authenticating", "speech", {}, { kind: "digits", length: 4 }],
    ["Collecting", "speech", {}, { kind: "none" }],
    ["Collecting", "dtmf", {}, { kind: "none" }],
    ["Collecting", "dtmf", { location: "Bay 4", hazard_type: "forklift" }, { kind: "number", maxDigits: 4 }],
    ["Collecting", "dtmf", { location: "Bay 4", hazard_type: "forklift", people_involved: { count: 1 } }, { kind: "single" }],
    ["Completed", "dtmf", {}, { kind: "none" }],
  ] as const)("%s in %s mode with slots %j expects %j", (name, inputMode, slots, expected) => {
    expect(expectationFor(state({ name, inputMode }), slots)).toEqual(expected);
  });
});

describe("pressKey", () => {
  it("completes an employee ID on the fourth digit", () => {
    expect(typeKeys("0427", id)).toEqual({ entry: "0427", buffer: "" });
    expect(typeKeys("042", id)).toEqual({ buffer: "042" });
  });

  it("submits a short entry with #, clears with *, and ignores # with nothing typed", () => {
    expect(typeKeys("04#", id)).toEqual({ entry: "04", buffer: "" });
    expect(typeKeys("04*27", id)).toEqual({ buffer: "27" });
    expect(pressKey("", "#", id)).toEqual({ status: "ignored", buffer: "" });
    expect(pressKey("", "#", { kind: "single" })).toEqual({ status: "ignored", buffer: "" });
  });

  it("answers single-key questions with the first digit and ignores letters A to D", () => {
    expect(pressKey("", "2", { kind: "single" })).toEqual({ status: "complete", entry: "2", buffer: "" });
    expect(pressKey("", "A", { kind: "single" })).toEqual({ status: "ignored", buffer: "" });
  });

  it("ignores every key where no keypad answer is expected", () => {
    for (const key of ["1", "#", "*"]) expect(pressKey("12", key, { kind: "none" })).toEqual({ status: "ignored", buffer: "" });
  });

  it("never holds more keys than the entry allows", async () => {
    await fc.assert(
      fc.property(fc.array(fc.constantFrom("0", "1", "5", "9", "#", "*", "A"), { maxLength: 30 }), (keys) => {
        let buffer = "";
        for (const key of keys) {
          const result = pressKey(buffer, key, id);
          buffer = result.buffer;
          expect(buffer.length).toBeLessThan(4);
          if (result.status === "complete") expect(result.entry).toMatch(/^[0-9]{1,4}$/);
        }
      }),
    );
  });
});

describe("keypad answers", () => {
  it("maps 1, 2 and 3 to yes, no and not sure", () => {
    expect(["1", "2", "3", "4", "0"].map(immediateRiskFromKey)).toEqual(["yes", "no", "unknown", undefined, undefined]);
  });

  it("accepts people counts from 0 to 1000", () => {
    expect(["0", "3", "0012", "1000", "1001", "", "12a"].map(peopleCountFromKeys)).toEqual([0, 3, 12, 1000, undefined, undefined, undefined]);
  });
});

describe("unclear speech", () => {
  it.each(["", "   ", "...", "um", "Uh, um.", "hmm mm"])("treats %j as unclear", (text) => {
    expect(isUnclearSpeech(text)).toBe(true);
  });

  it.each(["yes", "bay four", "um the forklift", "4"])("treats %j as clear", (text) => {
    expect(isUnclearSpeech(text)).toBe(false);
  });
});
