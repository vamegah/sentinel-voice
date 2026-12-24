// Transcript redaction before persistence (T-017; decision D-04, design Correctness Property 9,
// steering rule 40). Pure and deterministic. Removes:
// - email addresses                                  -> [email]
// - phone numbers (7 or more digits, with separators) -> [phone]
// - 4-digit numbers, such as employee IDs (req. 4.2)  -> [id]
// - runs of 4 or more spoken digit words ("zero four two seven") -> [id]
// - names from the tenant employee directory (full names and name parts of 3+ letters) -> [name]
// The result is a RedactedText brand: persistence functions for transcripts accept only this type, so
// unredacted text cannot be stored by mistake (enforced by the compiler).

declare const redactedBrand: unique symbol;
export type RedactedText = string & { readonly [redactedBrand]: true };

export interface RedactionCounts {
  readonly email: number;
  readonly phone: number;
  readonly id: number;
  readonly name: number;
}

export interface RedactionResult {
  readonly text: RedactedText;
  readonly counts: RedactionCounts;
}

const emailPattern = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const phonePattern = /\+?\p{Nd}(?:[\s().-]*\p{Nd}){6,}/gu;
const fourDigitPattern = /(?<!\p{Nd})\p{Nd}{4}(?!\p{Nd})/gu;
const digitWord = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)";
const spokenDigitsPattern = new RegExp(`(?<![\\p{L}])${digitWord}(?:[\\s,-]+${digitWord}){3,}(?![\\p{L}])`, "giu");

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds a reusable redactor for one tenant's directory names. Name matching is whole-word and
 * case-insensitive. Name parts shorter than 3 letters are matched only as part of the full name.
 */
export function createRedactor(directoryNames: readonly string[] = []): (text: string) => RedactionResult {
  const terms = new Set<string>();
  for (const raw of directoryNames) {
    const name = raw.replace(/\s+/g, " ").trim();
    if (name.length === 0) continue;
    terms.add(name);
    for (const part of name.split(" ")) if ([...part].length >= 3) terms.add(part);
  }
  // Longest first, so "Jane Doe" is replaced before "Jane".
  const ordered = [...terms].sort((a, b) => b.length - a.length).map((term) => escapeRegExp(term).replace(/ /g, "\\s+"));
  const namePattern = ordered.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${ordered.join("|")})(?![\\p{L}\\p{N}])`, "giu") : undefined;

  return (text: string): RedactionResult => {
    const counts = { email: 0, phone: 0, id: 0, name: 0 };
    let result = text.normalize("NFC");
    result = result.replace(emailPattern, () => {
      counts.email += 1;
      return "[email]";
    });
    result = result.replace(phonePattern, () => {
      counts.phone += 1;
      return "[phone]";
    });
    result = result.replace(fourDigitPattern, () => {
      counts.id += 1;
      return "[id]";
    });
    result = result.replace(spokenDigitsPattern, () => {
      counts.id += 1;
      return "[id]";
    });
    if (namePattern !== undefined) {
      result = result.replace(namePattern, () => {
        counts.name += 1;
        return "[name]";
      });
    }
    return { text: result as RedactedText, counts };
  };
}

/** Convenience wrapper without directory names. */
export function redactTranscript(text: string, directoryNames: readonly string[] = []): RedactionResult {
  return createRedactor(directoryNames)(text);
}
