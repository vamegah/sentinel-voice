// T-017: transcript redaction. Unit cases plus fuzz (property) tests for design Correctness Property 9:
// for any transcript containing phone numbers, emails, employee IDs or directory names, the redacted text
// contains none of them. All names, numbers and addresses are synthetic.
import * as fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createRedactor, redactTranscript, type RedactedText } from "../../src/domain/redact.js";

const directory = ["Jane Doe", "Arjun Mehta", "Li Wu", "María José Núñez"];
const redact = createRedactor(directory);

describe("unit cases", () => {
  it.each([
    ["email", "send it to jane.doe@example.invalid now", "send it to [email] now"],
    ["phone with separators", "call +1 (500) 555-0106 back", "call [phone] back"],
    ["phone plain", "my number is 5005550106", "my number is [phone]"],
    ["employee id", "my ID is 0427", "my ID is [id]"],
    ["spoken employee id", "it's zero four two seven", "it's [id]"],
    ["spoken id with commas", "oh, four, two, seven, thanks", "[id], thanks"],
    ["full name", "Jane Doe saw it", "[name] saw it"],
    ["name part", "jane slipped", "[name] slipped"],
    ["name across whitespace", "arjun\n mehta was there", "[name] was there"],
    ["accented name", "María José Núñez reported", "[name] reported"],
    ["short part only as full name", "Li Wu and the wu-tang", "[name] and the wu-tang"],
  ])("redacts %s", (_label, input, expected) => {
    expect(redact(input).text).toBe(expected);
  });

  it("does not redact words that only contain a name", () => {
    expect(redact("the janet fence and the doer").text).toBe("the janet fence and the doer");
  });

  it("keeps ordinary incident text", () => {
    const text = "Forklift reversed near bay four, nobody hurt, area taped off.";
    expect(redact(text).text).toBe(text);
  });

  it("counts what it removed", () => {
    expect(redact("Jane Doe, 0427, +15005550106, jane@example.invalid").counts).toEqual({ email: 1, phone: 1, id: 1, name: 1 });
  });

  it("works without a directory", () => {
    expect(redactTranscript("Jane Doe 0427").text).toBe("Jane Doe [id]");
  });

  it("returns a RedactedText brand that plain strings do not satisfy", () => {
    expectTypeOf(redact("x").text).toEqualTypeOf<RedactedText>();
    expectTypeOf<string>().not.toMatchTypeOf<RedactedText>();
  });
});

describe("fuzz", () => {
  const filler = fc.string({ maxLength: 30 }).map((text) => text.replace(/[\p{L}\p{N}@]/gu, " "));
  const word = fc.constantFrom("fall", "bay", "scaffold", "forklift", "spill", "ladder", "the", "near");
  const sentence = fc.array(fc.oneof(word, filler), { maxLength: 8 }).map((parts) => parts.join(" "));
  // Numeric and email secrets may touch other text directly. Word secrets (names, spoken digits) are
  // separated from neighbouring words, as speech-to-text output is; glued words are not names.
  const touchingSecret = fc.oneof(
    fc.stringMatching(/^\+1[2-9][0-9]{9}$/),
    fc.stringMatching(/^[2-9][0-9]{2}-[0-9]{3}-[0-9]{4}$/),
    fc.stringMatching(/^[0-9]{4}$/),
    fc.stringMatching(/^[a-z]{2,8}\.[a-z]{2,8}@example\.invalid$/),
  );
  const wordSecret = fc.oneof(
    fc.constantFrom(...directory),
    fc.constantFrom("zero four two seven", "nine nine one one", "one two three four five"),
  );
  const planting = fc.oneof(
    fc.tuple(touchingSecret, fc.constantFrom("", " ", ", ", ". ")),
    fc.tuple(wordSecret, fc.constantFrom(" ", ", ", ". ", "\n")),
  );
  const secret = fc.oneof(touchingSecret, wordSecret);

  it("never leaves a planted secret in the output (Correctness Property 9)", async () => {
    await fc.assert(
      fc.property(sentence, planting, sentence, (before, [planted, separator], after) => {
        const output = redact(`${before}${separator}${planted}${separator}${after}`).text;
        return !output.toLowerCase().includes(planted.toLowerCase());
      }),
      { numRuns: 3000 },
    );
  });

  it("is idempotent", async () => {
    await fc.assert(
      fc.property(sentence, secret, (text, planted) => {
        const once = redact(`${text} ${planted}`).text;
        return redact(once).text === once;
      }),
      { numRuns: 1000 },
    );
  });

  it("is deterministic", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (text) => redact(text).text === redact(text).text),
      { numRuns: 1000 },
    );
  });
});
