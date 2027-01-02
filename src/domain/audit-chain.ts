// Audit hash chain (T-022; requirements 4.4 and 6 Audit, decision D-06, design Correctness Property 6).
// Pure. Records follow contracts/schemas/audit-event.schema.json. The hash of a record is SHA-256 hex over
// the canonical JSON of the record without its hash field (keys sorted at every level, no whitespace).
// The first record of a tenant chain has prev_hash of 64 zeros and seq 1; each next record has seq + 1
// and prev_hash equal to the previous hash. The chain is tamper-evident, not immutable (D-06).
import { createHash } from "node:crypto";
import { z } from "zod";
import { ValidationError } from "../errors/index.js";

export const auditEventTypes = [
  "call_start",
  "call_rejected",
  "consent",
  "consent_declined",
  "auth_ok",
  "auth_fail",
  "auth_locked",
  "slots_updated",
  "severity_decided",
  "escalation_decided",
  "handoff_started",
  "handoff_failed",
  "report_finalized",
  "ticket_created",
  "ticket_failed",
  "call_abandoned",
  "call_failed",
  "call_ended",
  "retention_run",
  "personal_data_deleted",
  "export",
  "config_change",
  "spend_alert",
] as const;
export type AuditEventType = (typeof auditEventTypes)[number];

export const genesisHash = "0".repeat(64);
export const auditSchemaVersion = "1.0.0";

export type AuditPayloadValue = string | number | boolean;

export interface AuditRecord {
  readonly schema_version: typeof auditSchemaVersion;
  readonly seq: number;
  readonly tenant_id: string;
  readonly call_id?: string;
  readonly correlation_id: string;
  readonly event_type: AuditEventType;
  readonly event_key: string;
  readonly actor: string;
  readonly payload: Readonly<Record<string, AuditPayloadValue>>;
  readonly created_at: string;
  readonly prev_hash: string;
  readonly hash: string;
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** Mirrors the contract's rules for the parts a caller supplies; values without spaces only (no free text). */
export const auditAppendSchema = z
  .object({
    callId: uuid.optional(),
    eventType: z.enum(auditEventTypes),
    eventKey: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
    actor: z.string().regex(/^(system|tok_[A-Za-z0-9]{16,64})$/),
    payload: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
        z.union([z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/), z.number().int(), z.boolean()]),
      )
      .refine((payload) => Object.keys(payload).length <= 32, { message: "at most 32 payload fields" }),
  })
  .strict();

export type ValidAuditAppend = z.output<typeof auditAppendSchema>;

/** Validates an append request. Throws ValidationError with field paths only. */
export function validateAuditAppend(raw: unknown): ValidAuditAppend {
  const result = auditAppendSchema.safeParse(raw);
  if (!result.success) throw new ValidationError("audit event", [...new Set(result.error.issues.map((issue) => issue.path.map(String).join(".") || "(root)"))]);
  return result.data;
}

/** Canonical JSON: object keys sorted at every level, no whitespace, undefined members dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError("non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
}

export function computeAuditHash(record: Omit<AuditRecord, "hash">): string {
  return createHash("sha256").update(canonicalJson(record)).digest("hex");
}

/** Builds the next record of a chain. */
export function buildAuditRecord(input: {
  previous: Pick<AuditRecord, "seq" | "hash"> | undefined;
  tenantId: string;
  correlationId: string;
  createdAt: Date;
  event: ValidAuditAppend;
}): AuditRecord {
  const withoutHash: Omit<AuditRecord, "hash"> = {
    schema_version: auditSchemaVersion,
    seq: (input.previous?.seq ?? 0) + 1,
    tenant_id: input.tenantId,
    ...(input.event.callId === undefined ? {} : { call_id: input.event.callId }),
    correlation_id: input.correlationId,
    event_type: input.event.eventType,
    event_key: input.event.eventKey,
    actor: input.event.actor,
    payload: input.event.payload,
    created_at: input.createdAt.toISOString(),
    prev_hash: input.previous?.hash ?? genesisHash,
  };
  return { ...withoutHash, hash: computeAuditHash(withoutHash) };
}

export type ChainBreakReason = "gap_or_reorder" | "prev_hash_mismatch" | "hash_mismatch" | "wrong_tenant";
export type ChainVerification = { readonly valid: true; readonly records: number } | { readonly valid: false; readonly brokenAtSeq: number; readonly reason: ChainBreakReason };

/** Where a sealed segment ends: its last sequence number and that record's hash (a row of audit_segments). */
export interface SealAnchor {
  readonly lastSeq: number;
  readonly lastHash: string;
}
export type SealBreakReason = "sealed_record_missing" | "sealed_hash_mismatch";
export type AnchoredVerification =
  | { readonly valid: true; readonly records: number; readonly unsealedRecords: number }
  | { readonly valid: false; readonly brokenAtSeq: number; readonly reason: ChainBreakReason | SealBreakReason };

/**
 * Threat-model F-06 (owner approved 2027-01-01). verifyChain checks only the links among the records it is given,
 * so removing the newest records, or the whole chain, leaves a valid shorter chain. This also checks the chain
 * against the sealed segments: every segment's last record must still exist with the hash recorded when it was
 * sealed. Records added after the last seal have no anchor; their number is returned as unsealedRecords so the
 * caller can say how much of the chain this check covers. The anchors are only as trustworthy as the segment
 * ledger they come from; the S3 copies (lock_verified segments) are the copies outside the database.
 */
export function verifyChainAgainstSeals(tenantId: string, records: readonly AuditRecord[], seals: readonly SealAnchor[]): AnchoredVerification {
  const chain = verifyChain(tenantId, records);
  if (!chain.valid) return chain;
  let sealedThrough = 0;
  for (const seal of [...seals].sort((a, b) => a.lastSeq - b.lastSeq)) {
    // After verifyChain, records[i].seq is i + 1, so a sequence number gives its index directly.
    const record = records[seal.lastSeq - 1];
    if (record === undefined) return { valid: false, brokenAtSeq: records.length + 1, reason: "sealed_record_missing" };
    if (record.hash !== seal.lastHash) return { valid: false, brokenAtSeq: seal.lastSeq, reason: "sealed_hash_mismatch" };
    sealedThrough = Math.max(sealedThrough, seal.lastSeq);
  }
  return { valid: true, records: records.length, unsealedRecords: records.length - sealedThrough };
}

/** Verifies one tenant's chain. Records must be given in stored order (by seq). */
export function verifyChain(tenantId: string, records: readonly AuditRecord[]): ChainVerification {
  let expectedSeq = 1;
  let expectedPrev = genesisHash;
  for (const record of records) {
    if (record.tenant_id !== tenantId) return { valid: false, brokenAtSeq: record.seq, reason: "wrong_tenant" };
    if (record.seq !== expectedSeq) return { valid: false, brokenAtSeq: expectedSeq, reason: "gap_or_reorder" };
    if (record.prev_hash !== expectedPrev) return { valid: false, brokenAtSeq: record.seq, reason: "prev_hash_mismatch" };
    const { hash, ...withoutHash } = record;
    if (computeAuditHash(withoutHash) !== hash) return { valid: false, brokenAtSeq: record.seq, reason: "hash_mismatch" };
    expectedSeq += 1;
    expectedPrev = hash;
  }
  return { valid: true, records: records.length };
}
