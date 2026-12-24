// Incident slot schemas and validators (T-013; requirements 4.1 and 1, design Components "LLM tools").
// Pure domain logic: no I/O, clock or randomness. LLM tool arguments are untrusted; they are validated
// here before any use, and this module is at least as strict as contracts/schemas/llm-tools.schema.json
// (extractIncidentFieldsInput). Errors carry field paths only, never values.
import { z } from "zod";
import { ValidationError } from "../errors/index.js";

export const injuryTypes = ["none", "first_aid", "medical_treatment", "lost_time", "fatality", "unknown"] as const;
export type InjuryType = (typeof injuryTypes)[number];

export const immediateRiskValues = ["yes", "no", "unknown"] as const;
export type ImmediateRisk = (typeof immediateRiskValues)[number];

/** Slots that must be filled before a report can be confirmed (requirements 4.1). */
export const requiredSlots = ["location", "hazard_type", "people_involved", "immediate_risk", "corrective_action_taken"] as const;
export type RequiredSlot = (typeof requiredSlots)[number];

export interface PeopleInvolved {
  readonly count: number;
  readonly injured_count?: number;
  readonly injury_type?: InjuryType;
}

/** Slot values collected so far. Every field is optional while the conversation is in progress. */
export interface IncidentSlots {
  readonly location?: string;
  readonly hazard_type?: string;
  readonly severity_described?: string;
  readonly people_involved?: PeopleInvolved;
  readonly immediate_risk?: ImmediateRisk;
  readonly corrective_action_taken?: string;
  readonly regulatory_category?: string;
}

/** A complete set of slots, ready for confirmation, severity rules and the ticket. */
export interface CompleteIncidentSlots extends IncidentSlots {
  readonly location: string;
  readonly hazard_type: string;
  readonly people_involved: PeopleInvolved;
  readonly immediate_risk: ImmediateRisk;
  readonly corrective_action_taken: string;
}

const maxTextLength = 500;

/** Trims, collapses inner whitespace, and rejects empty or over-long text. */
const slotText = z
  .string()
  // Length is checked before normalization too, so this is never looser than the contract's maxLength.
  .max(maxTextLength, `must be at most ${String(maxTextLength)} characters`)
  .transform((value) => value.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1, "must not be empty").max(maxTextLength, `must be at most ${String(maxTextLength)} characters`));

const peopleInvolvedSchema = z
  .object({
    count: z.number().int().min(0).max(1000),
    injured_count: z.number().int().min(0).max(1000).optional(),
    injury_type: z.enum(injuryTypes).optional(),
  })
  .strict()
  .superRefine((people, context) => {
    if (people.injured_count !== undefined && people.injured_count > people.count) {
      context.addIssue({ code: "custom", path: ["injured_count"], message: "must not exceed count" });
    }
    if (people.injury_type === "none" && people.injured_count !== undefined && people.injured_count > 0) {
      context.addIssue({ code: "custom", path: ["injury_type"], message: "cannot be none when people are injured" });
    }
    if (people.injured_count === 0 && people.injury_type !== undefined && people.injury_type !== "none" && people.injury_type !== "unknown") {
      context.addIssue({ code: "custom", path: ["injury_type"], message: "requires at least one injured person" });
    }
  });

/** Schema of one slot update, matching the extract_incident_fields tool arguments. */
export const slotUpdateSchema = z
  .object({
    location: slotText.optional(),
    hazard_type: slotText.optional(),
    severity_described: slotText.optional(),
    people_involved: peopleInvolvedSchema.optional(),
    immediate_risk: z.enum(immediateRiskValues).optional(),
    corrective_action_taken: slotText.optional(),
    regulatory_category: slotText.optional(),
  })
  .strict();

export type SlotUpdate = IncidentSlots;

function issuePaths(error: z.ZodError): string[] {
  return [...new Set(error.issues.map((issue) => issue.path.map(String).join(".") || "(root)"))];
}

/** Validates untrusted slot input (for example LLM tool arguments). Throws ValidationError with paths only. */
export function validateSlotUpdate(raw: unknown): SlotUpdate {
  const result = slotUpdateSchema.safeParse(raw);
  if (!result.success) throw new ValidationError("slot update", issuePaths(result.error));
  const update: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result.data)) if (value !== undefined) update[key] = value;
  return update as SlotUpdate;
}

/** Applies a validated update. Later values replace earlier ones; omitted fields keep their value. */
export function mergeSlots(current: IncidentSlots, update: SlotUpdate): IncidentSlots {
  return { ...current, ...update };
}

/** Required slots that are still empty, in the fixed order of requiredSlots. */
export function missingSlots(slots: IncidentSlots): RequiredSlot[] {
  return requiredSlots.filter((slot) => slots[slot] === undefined);
}

export function isComplete(slots: IncidentSlots): slots is CompleteIncidentSlots {
  return missingSlots(slots).length === 0;
}

/** Returns the complete slots or throws ValidationError naming the missing slots. */
export function finalizeSlots(slots: IncidentSlots): CompleteIncidentSlots {
  // Re-validate the whole set, so a value that bypassed validateSlotUpdate cannot reach a ticket.
  const revalidated = validateSlotUpdate(slots);
  const missing = missingSlots(revalidated);
  if (missing.length > 0) throw new ValidationError("incident slots", missing);
  return revalidated as CompleteIncidentSlots;
}
