// Deterministic caller-input interpretation (T-023). Pure. No LLM is used for consent, confirmation or
// the employee ID: these are safety and privacy decisions, so they come from fixed rules.

export type YesNo = "yes" | "no" | "unclear";

const yesWords = /^(yes|yeah|yep|yup|sure|ok|okay|correct|that'?s right|right|i agree|agree|continue)$/;
const noWords = /^(no|nope|nah|incorrect|wrong|that'?s wrong|not right|i do not agree|stop)$/;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Interprets a yes or no answer. DTMF 1 is yes and 2 is no; speech must be a short, clear answer. */
export function interpretYesNo(input: { kind: "speech"; text: string } | { kind: "dtmf"; digits: string }): YesNo {
  if (input.kind === "dtmf") return input.digits === "1" ? "yes" : input.digits === "2" ? "no" : "unclear";
  const text = normalize(input.text);
  if (yesWords.test(text)) return "yes";
  if (noWords.test(text)) return "no";
  // "yes please", "no thanks": first word decides only when the rest is a courtesy word.
  const match = /^(yes|yeah|yep|no|nope)(?: (please|thanks|thank you))?$/.exec(text);
  if (match !== null) return match[1]?.startsWith("n") === true ? "no" : "yes";
  return "unclear";
}

const fillerWords = new Set(["uh", "um", "umm", "uhm", "er", "erm", "ah", "eh", "hm", "hmm", "mm", "mhm"]);

/**
 * Low-confidence rule for speech (T-035). Conversation Relay prompt messages carry no transcription
 * confidence (INT-29), so a turn counts as unclear when it holds no letters or digits, or only filler
 * sounds ("um", "uh"). This is a text rule, not recognizer confidence (R-21 closed as a provider limitation,
 * 2026-12-29); it stands in for a confidence score and is not a measured value.
 */
export function isUnclearSpeech(text: string): boolean {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((token) => token !== "");
  return tokens.length === 0 || tokens.every((token) => fillerWords.has(token));
}

const digitWords: Readonly<Record<string, string>> = {
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

/**
 * Extracts a 4-digit employee ID (requirements 4.2) from DTMF or speech. Speech may use digits or digit
 * words ("zero four two seven"). Returns undefined unless exactly four digits are present.
 */
export function extractEmployeeId(input: { kind: "speech"; text: string } | { kind: "dtmf"; digits: string }): string | undefined {
  if (input.kind === "dtmf") {
    const digits = input.digits.replace(/[#*]/g, "");
    return /^[0-9]{4}$/.test(digits) ? digits : undefined;
  }
  const digits = input.text
    .toLowerCase()
    .split(/[\s,.-]+/)
    .map((token) => (/^[0-9]+$/.test(token) ? token : (digitWords[token] ?? "")))
    .join("");
  return /^[0-9]{4}$/.test(digits) ? digits : undefined;
}
