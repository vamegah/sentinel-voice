// T-022: audit hash chain (pure). Tampering, gaps, reordering and cross-tenant records are detected
// (design Correctness Property 6), records match the contract, and payloads cannot hold free text.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  auditEventTypes,
  buildAuditRecord,
  canonicalJson,
  computeAuditHash,
  genesisHash,
  validateAuditAppend,
  verifyChain,
  verifyChainAgainstSeals,
  type AuditRecord,
} from "../../src/domain/audit-chain.js";
import { ValidationError } from "../../src/errors/index.js";

const tenantId = "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10";
const otherTenant = "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21";
const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const callId = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";

const contract = JSON.parse(readFileSync(join(process.cwd(), "contracts", "schemas", "audit-event.schema.json"), "utf8")) as Record<string, unknown>;
const contractValid = new Ajv2020({ strict: true }).compile(contract);

function chain(length: number, tenant = tenantId): AuditRecord[] {
  const records: AuditRecord[] = [];
  for (let index = 0; index < length; index += 1) {
    records.push(
      buildAuditRecord({
        previous: records.at(-1),
        tenantId: tenant,
        correlationId,
        createdAt: new Date(Date.UTC(2027, 0, 2, 10, 0, index)),
        event: validateAuditAppend({ callId, eventType: "auth_fail", eventKey: `attempt-${String(index + 1)}`, actor: "system", payload: { attempt: index + 1, method: "dtmf" } }),
      }),
    );
  }
  return records;
}

describe("canonical JSON", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: "x" }, u: undefined })).toBe('{"a":{"c":"x","d":true},"b":1}');
  });

  it("is independent of key insertion order (property test)", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string({ minLength: 1, maxLength: 5 }), fc.oneof(fc.integer(), fc.boolean(), fc.string({ maxLength: 8 }))), (object) => {
        const reversed = Object.fromEntries(Object.entries(object).reverse());
        return canonicalJson(object) === canonicalJson(reversed);
      }),
      { numRuns: 500 },
    );
  });
});

describe("building records", () => {
  it("produces contract-valid records that link to each other", () => {
    const records = chain(3);
    expect(records.map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(records[0]?.prev_hash).toBe(genesisHash);
    expect(records[1]?.prev_hash).toBe(records[0]?.hash);
    for (const record of records) expect(contractValid(record)).toBe(true);
  });

  it("omits call_id for tenant-level events and stays contract-valid", () => {
    const record = buildAuditRecord({
      previous: undefined,
      tenantId,
      correlationId,
      createdAt: new Date("2027-01-02T10:00:00.000Z"),
      event: validateAuditAppend({ eventType: "export", eventKey: "export-1", actor: "tok_USER0000000000000001", payload: { format: "csv" } }),
    });
    expect("call_id" in record).toBe(false);
    expect(contractValid(record)).toBe(true);
  });

  it("hashes the canonical JSON of the record without its hash", () => {
    const [record] = chain(1);
    if (record === undefined) throw new Error("no record");
    const { hash, ...rest } = record;
    expect(hash).toBe(computeAuditHash(rest));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("append validation (no personal data)", () => {
  const valid = { callId, eventType: "consent", eventKey: "1", actor: "system", payload: { method: "dtmf" } };

  it.each([
    ["payload.note", { ...valid, payload: { note: "caller Jane Doe said yes" } }],
    ["payload.phone", { ...valid, payload: { phone: "+1 500 555 0106" } }],
    ["payload.nested", { ...valid, payload: { nested: { a: 1 } } }],
    ["payload.ratio", { ...valid, payload: { ratio: 0.5 } }],
    ["eventType", { ...valid, eventType: "anything" }],
    ["actor", { ...valid, actor: "jane" }],
    ["eventKey", { ...valid, eventKey: "has spaces" }],
    ["(root)", { ...valid, transcript: "x" }],
  ])("rejects %s", (path, raw) => {
    try {
      validateAuditAppend(raw);
      throw new Error("expected a ValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).paths).toEqual([path]);
    }
  });

  it("accepts every contract event type", () => {
    for (const eventType of auditEventTypes) expect(validateAuditAppend({ ...valid, eventType }).eventType).toBe(eventType);
  });
});

describe("verification (Correctness Property 6)", () => {
  it("accepts an intact chain and an empty chain", () => {
    expect(verifyChain(tenantId, chain(5))).toEqual({ valid: true, records: 5 });
    expect(verifyChain(tenantId, [])).toEqual({ valid: true, records: 0 });
  });

  it("detects a modified payload", () => {
    const records = chain(4);
    const tampered = records.map((record) => (record.seq === 2 ? { ...record, payload: { ...record.payload, method: "voice" } } : record));
    expect(verifyChain(tenantId, tampered)).toEqual({ valid: false, brokenAtSeq: 2, reason: "hash_mismatch" });
  });

  it("detects a modified record whose hash was recomputed", () => {
    const records = chain(4);
    const second = records[1];
    if (second === undefined) throw new Error("no record");
    const { hash: _old, ...rest } = { ...second, actor: "tok_FORGED00000000000001" };
    const forged = { ...rest, hash: computeAuditHash(rest) };
    const tampered = records.map((record) => (record.seq === 2 ? forged : record));
    expect(verifyChain(tenantId, tampered)).toEqual({ valid: false, brokenAtSeq: 3, reason: "prev_hash_mismatch" });
    expect(_old).not.toBe(forged.hash);
  });

  it("detects a deleted record (gap)", () => {
    const records = chain(4).filter((record) => record.seq !== 2);
    expect(verifyChain(tenantId, records)).toEqual({ valid: false, brokenAtSeq: 2, reason: "gap_or_reorder" });
  });

  it("detects reordered records", () => {
    const [a, b, c] = chain(3);
    if (a === undefined || b === undefined || c === undefined) throw new Error("no records");
    expect(verifyChain(tenantId, [a, c, b])).toEqual({ valid: false, brokenAtSeq: 2, reason: "gap_or_reorder" });
  });

  it("detects a record of another tenant in the chain", () => {
    const records = [...chain(2), ...chain(1, otherTenant)];
    expect(verifyChain(tenantId, records)).toEqual({ valid: false, brokenAtSeq: 1, reason: "wrong_tenant" });
  });

  it("any single change to any field of any record breaks the chain (property test)", async () => {
    const records = chain(6);
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: records.length - 1 }),
        fc.constantFrom("event_key", "actor", "created_at", "correlation_id", "payload", "event_type"),
        (index, field) => {
          const changed = records.map((record, position) => {
            if (position !== index) return record;
            switch (field) {
              case "event_key":
                return { ...record, event_key: `${record.event_key}x` };
              case "actor":
                return { ...record, actor: "tok_FORGED00000000000001" };
              case "created_at":
                return { ...record, created_at: "2030-01-01T00:00:00.000Z" };
              case "correlation_id":
                return { ...record, correlation_id: "11111111-1111-4111-8111-111111111111" };
              case "payload":
                return { ...record, payload: { attempt: 99 } };
              default:
                return { ...record, event_type: "consent" as const };
            }
          });
          return !verifyChain(tenantId, changed).valid;
        },
      ),
      { numRuns: 300 },
    );
  });
});

// Threat-model F-06: the chain is also checked against the sealed segments' last records.
describe("verification against sealed segments", () => {
  const anchor = (records: readonly AuditRecord[], lastSeq: number) => ({ lastSeq, lastHash: records[lastSeq - 1]?.hash ?? "" });

  it("is valid and counts the unsealed newest records", () => {
    const records = chain(7);
    expect(verifyChainAgainstSeals(tenantId, records, [])).toEqual({ valid: true, records: 7, unsealedRecords: 7 });
    expect(verifyChainAgainstSeals(tenantId, records, [anchor(records, 3)])).toEqual({ valid: true, records: 7, unsealedRecords: 4 });
    expect(verifyChainAgainstSeals(tenantId, records, [anchor(records, 6), anchor(records, 3)])).toEqual({ valid: true, records: 7, unsealedRecords: 1 });
    expect(verifyChainAgainstSeals(tenantId, records, [anchor(records, 3), anchor(records, 7)])).toEqual({ valid: true, records: 7, unsealedRecords: 0 });
    expect(verifyChainAgainstSeals(tenantId, [], [])).toEqual({ valid: true, records: 0, unsealedRecords: 0 });
  });

  it("detects removal of the newest sealed records, which verifyChain alone accepts", () => {
    const records = chain(6);
    const seals = [anchor(records, 3), anchor(records, 6)];
    const truncated = records.slice(0, 4);
    expect(verifyChain(tenantId, truncated)).toEqual({ valid: true, records: 4 });
    expect(verifyChainAgainstSeals(tenantId, truncated, seals)).toEqual({ valid: false, brokenAtSeq: 5, reason: "sealed_record_missing" });
  });

  it("detects removal of the whole chain", () => {
    const records = chain(3);
    expect(verifyChain(tenantId, [])).toEqual({ valid: true, records: 0 });
    expect(verifyChainAgainstSeals(tenantId, [], [anchor(records, 3)])).toEqual({ valid: false, brokenAtSeq: 1, reason: "sealed_record_missing" });
  });

  it("detects a chain rewritten consistently after it was sealed", () => {
    const original = chain(4);
    const rewritten: AuditRecord[] = [];
    for (const record of original) {
      rewritten.push(
        buildAuditRecord({
          previous: rewritten.at(-1),
          tenantId,
          correlationId,
          createdAt: new Date(record.created_at),
          event: validateAuditAppend({ callId, eventType: "auth_fail", eventKey: record.event_key, actor: "system", payload: { attempt: 99, method: "voice" } }),
        }),
      );
    }
    expect(verifyChain(tenantId, rewritten)).toEqual({ valid: true, records: 4 });
    expect(verifyChainAgainstSeals(tenantId, rewritten, [anchor(original, 2), anchor(original, 4)])).toEqual({ valid: false, brokenAtSeq: 2, reason: "sealed_hash_mismatch" });
  });

  it("reports a broken link first, as verifyChain does", () => {
    const records = chain(4);
    const tampered = records.map((record, index) => (index === 1 ? { ...record, payload: { attempt: 42, method: "dtmf" } } : record));
    expect(verifyChainAgainstSeals(tenantId, tampered, [anchor(records, 4)])).toEqual({ valid: false, brokenAtSeq: 2, reason: "hash_mismatch" });
  });
});
