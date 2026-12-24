// Deterministic severity rules engine (T-014; requirements 4.3 "the LLM proposes; the rules engine disposes",
// decision D-02, design Correctness Property 1). Pure: no I/O, clock or randomness.
// - A tenant's severity matrix is versioned data, validated before use.
// - The level is the most severe level of all matching rules, or the matrix default when none match.
// - An LLM proposal never changes the level. If it proposes a more severe level, review_flag is set.
import { z } from "zod";
import { ValidationError } from "../errors/index.js";
import { immediateRiskValues, injuryTypes, type IncidentSlots } from "./slots.js";

export const severityLevels = ["S1", "S2", "S3", "S4"] as const;
export type SeverityLevel = (typeof severityLevels)[number];

/** Lower rank is more severe: S1 = 0 (critical) to S4 = 3 (low or near-miss). */
export function severityRank(level: SeverityLevel): number {
  return severityLevels.indexOf(level);
}

export function moreSevere(a: SeverityLevel, b: SeverityLevel): SeverityLevel {
  return severityRank(a) <= severityRank(b) ? a : b;
}

const keyword = z
  .string()
  .transform((value) => value.replace(/\s+/g, " ").trim().toLowerCase())
  .pipe(z.string().min(2).max(100));

const conditionSchema = z
  .object({
    injury_type: z.array(z.enum(injuryTypes)).min(1).optional(),
    immediate_risk: z.array(z.enum(immediateRiskValues)).min(1).optional(),
    min_injured: z.number().int().min(1).max(1000).optional(),
    min_people: z.number().int().min(1).max(1000).optional(),
    hazard_keywords: z.array(keyword).min(1).optional(),
    regulatory_keywords: z.array(keyword).min(1).optional(),
  })
  .strict()
  .refine((when) => Object.values(when).some((value) => value !== undefined), { message: "a rule needs at least one condition" });

export const severityMatrixSchema = z
  .object({
    matrix_version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
    label: z.string().min(1).max(300),
    default_level: z.enum(severityLevels),
    rules: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
            level: z.enum(severityLevels),
            when: conditionSchema,
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict()
  .superRefine((matrix, context) => {
    const seen = new Set<string>();
    matrix.rules.forEach((rule, index) => {
      if (seen.has(rule.id)) context.addIssue({ code: "custom", path: ["rules", index, "id"], message: "duplicate rule id" });
      seen.add(rule.id);
    });
  });

export type SeverityMatrix = z.output<typeof severityMatrixSchema>;
export type SeverityRule = SeverityMatrix["rules"][number];

/** Validates a severity matrix. Throws ValidationError with field paths only. */
export function parseSeverityMatrix(raw: unknown): SeverityMatrix {
  const result = severityMatrixSchema.safeParse(raw);
  if (!result.success) {
    throw new ValidationError("severity matrix", [...new Set(result.error.issues.map((issue) => issue.path.map(String).join(".") || "(root)"))]);
  }
  return result.data;
}

function normalized(text: string | undefined): string | undefined {
  return text === undefined ? undefined : text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** All conditions of a rule must hold (AND). A condition on an empty slot does not hold. */
function ruleMatches(rule: SeverityRule, slots: IncidentSlots): boolean {
  const when = rule.when;
  const people = slots.people_involved;
  const checks: boolean[] = [];
  if (when.injury_type !== undefined) checks.push(people?.injury_type !== undefined && when.injury_type.includes(people.injury_type));
  if (when.immediate_risk !== undefined) checks.push(slots.immediate_risk !== undefined && when.immediate_risk.includes(slots.immediate_risk));
  if (when.min_injured !== undefined) checks.push(people?.injured_count !== undefined && people.injured_count >= when.min_injured);
  if (when.min_people !== undefined) checks.push(people !== undefined && people.count >= when.min_people);
  if (when.hazard_keywords !== undefined) {
    const hazard = normalized(slots.hazard_type);
    checks.push(hazard !== undefined && when.hazard_keywords.some((word) => hazard.includes(word)));
  }
  if (when.regulatory_keywords !== undefined) {
    const category = normalized(slots.regulatory_category);
    checks.push(category !== undefined && when.regulatory_keywords.some((word) => category.includes(word)));
  }
  return checks.length > 0 && checks.every(Boolean);
}

export interface RulesResult {
  readonly level: SeverityLevel;
  readonly matrixVersion: string;
  /** IDs of matching rules, in matrix order. Empty when the default level applies. */
  readonly matchedRuleIds: readonly string[];
}

/** Evaluates the matrix against the slots collected so far. Deterministic. */
export function evaluateSeverity(slots: IncidentSlots, matrix: SeverityMatrix): RulesResult {
  const matched = matrix.rules.filter((rule) => ruleMatches(rule, slots));
  const level = matched.reduce<SeverityLevel>((current, rule) => moreSevere(current, rule.level), matrix.default_level);
  return { level, matrixVersion: matrix.matrix_version, matchedRuleIds: matched.map((rule) => rule.id) };
}

export interface SeverityDecision extends RulesResult {
  /** The model's proposal, if any. Recorded for review only; it never sets the level. */
  readonly proposedLevel?: SeverityLevel;
  /** True when the model proposed a more severe level than the rules (D-02): the ticket is flagged for review. */
  readonly reviewFlag: boolean;
}

/**
 * Final severity decision: the rules result, plus the review flag from comparing an optional LLM
 * proposal. The proposal must already be schema-validated (classify_severity tool input).
 */
export function decideSeverity(slots: IncidentSlots, matrix: SeverityMatrix, proposedLevel?: SeverityLevel): SeverityDecision {
  const rules = evaluateSeverity(slots, matrix);
  const reviewFlag = proposedLevel !== undefined && severityRank(proposedLevel) < severityRank(rules.level);
  return proposedLevel === undefined ? { ...rules, reviewFlag } : { ...rules, proposedLevel, reviewFlag };
}
