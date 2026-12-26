// T-045 unit tests for sealed audit segments with fakes (no AWS, no database): segment hashes match the
// chain, tampered or broken chains are refused, a repeat after a crash adds nothing, and a segment is marked
// lock-verified only when the bucket and object checks pass (D-06).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { FakeAudit } from "../../src/adapters/fakes/services.js";
import { buildAuditRecord, genesisHash, validateAuditAppend, verifyChain, type AuditRecord } from "../../src/domain/audit-chain.js";
import { createLogger } from "../../src/observability/log.js";
import {
  buildSegment,
  checkLock,
  SealIntegrityError,
  SealService,
  segmentKey,
  type SegmentLedgerPort,
  type SegmentRow,
} from "../../src/persistence/seal.js";
import type { BucketLockState, LockMode, SealedObjectInfo, SealPut, SealPutResult, SealStorePort } from "../../src/ports/seal-store.js";
import type { AuditAppend } from "../../src/ports/services.js";
import type { Region } from "../../src/tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const otherTenant = "22222222-2222-4222-8222-222222222222";
const correlationId = "33333333-3333-4333-8333-333333333333";
const context = issueTenantContext({ tenantId, tenantRef: "tok_SEALTENANT00000001", region: "US", correlationId });
const day = 86_400_000;

function chain(count: number, tenant = tenantId): AuditRecord[] {
  const records: AuditRecord[] = [];
  for (let index = 0; index < count; index += 1) {
    const previous = records.at(-1);
    records.push(
      buildAuditRecord({
        previous: previous === undefined ? undefined : { seq: previous.seq, hash: previous.hash },
        tenantId: tenant,
        correlationId,
        createdAt: new Date(Date.UTC(2027, 0, 2, 10, 0, index)),
        event: validateAuditAppend({ eventType: "call_start", eventKey: `call.${String(index)}`, actor: "system", payload: { attempt: index } }),
      }),
    );
  }
  return records;
}

interface StoredObject {
  body: Uint8Array;
  sha256Base64: string;
  lockMode?: LockMode;
  retainUntil?: Date;
  versionId: string;
}

class FakeSealStore implements SealStorePort {
  readonly objects = new Map<string, StoredObject>();
  readonly puts: SealPut[] = [];
  bucket: BucketLockState = { versioningEnabled: true, objectLockEnabled: true };
  /** Simulates a bucket that stores the object but applies no lock. */
  ignoreLock = false;
  put(object: SealPut): Promise<SealPutResult> {
    this.puts.push(object);
    if (this.objects.has(object.key)) return Promise.resolve({ alreadyExists: true });
    const versionId = `v${String(this.objects.size + 1)}`;
    this.objects.set(object.key, {
      body: object.body,
      sha256Base64: object.sha256Base64,
      versionId,
      ...(this.ignoreLock ? {} : { lockMode: object.lockMode, retainUntil: object.retainUntil }),
    });
    return Promise.resolve({ alreadyExists: false, versionId });
  }
  head(key: string): Promise<SealedObjectInfo | undefined> {
    const stored = this.objects.get(key);
    if (stored === undefined) return Promise.resolve(undefined);
    return Promise.resolve({
      versionId: stored.versionId,
      sha256Base64: stored.sha256Base64,
      ...(stored.lockMode === undefined ? {} : { lockMode: stored.lockMode }),
      ...(stored.retainUntil === undefined ? {} : { retainUntil: stored.retainUntil }),
    });
  }
  bucketLockState(): Promise<BucketLockState> {
    return Promise.resolve(this.bucket);
  }
}

class FakeLedger implements SegmentLedgerPort {
  readonly rows = new Map<string, SegmentRow[]>();
  private of(context: TenantContext): SegmentRow[] {
    const rows = this.rows.get(context.tenantId) ?? [];
    this.rows.set(context.tenantId, rows);
    return rows;
  }
  last(context: TenantContext) {
    return Promise.resolve(this.of(context).at(-1));
  }
  unverified(context: TenantContext, limit: number) {
    return Promise.resolve(this.of(context).filter((row) => row.status === "uploaded").slice(0, limit));
  }
  list(context: TenantContext) {
    return Promise.resolve([...this.of(context)]);
  }
  insert(context: TenantContext, row: SegmentRow) {
    const rows = this.of(context);
    if (rows.some((existing) => existing.segmentNo === row.segmentNo)) return Promise.resolve(false);
    rows.push(row);
    return Promise.resolve(true);
  }
  markVerified(context: TenantContext, segmentNo: number, lock: { lockMode: LockMode; retainUntil: Date; verifiedAt: Date }) {
    const rows = this.of(context);
    const index = rows.findIndex((row) => row.segmentNo === segmentNo);
    const row = rows[index];
    if (row !== undefined) rows[index] = { ...row, status: "lock_verified", ...lock };
    return Promise.resolve();
  }
}

class RecordingAudit extends FakeAudit {
  readonly appended: AuditAppend[] = [];
  override append(context: TenantContext, event: AuditAppend) {
    this.appended.push(event);
    return super.append(context, event);
  }
}

function build(records: AuditRecord[], options: { store?: FakeSealStore; regions?: Region[]; lockMode?: LockMode } = {}) {
  const store = options.store ?? new FakeSealStore();
  const ledger = new FakeLedger();
  const audit = new RecordingAudit();
  const clock = new FakeClock("2027-01-02T12:00:00.000Z");
  const regions = options.regions ?? ["US"];
  const service = new SealService({
    ledger,
    records: { readRecords: (_context, fromSeq, limit) => Promise.resolve(records.filter((record) => record.seq >= fromSeq).slice(0, limit)) },
    storeFor: (region) => (regions.includes(region) ? store : undefined),
    audit,
    clock,
    logger: createLogger({ level: "error", clock, sink: () => undefined }),
    settings: { segmentSize: 10, lockMode: options.lockMode ?? "GOVERNANCE", lockDays: 1 },
  });
  return { service, store, ledger, audit, clock };
}

describe("buildSegment", () => {
  it("writes the records as canonical JSON lines whose hashes match the chain, with the file's SHA-256", () => {
    const records = chain(10);
    const segment = buildSegment(tenantId, records, 1, genesisHash);
    expect(segment).toMatchObject({ firstSeq: 1, lastSeq: 10, lastHash: records[9]?.hash });
    expect(segment.sha256Hex).toBe(createHash("sha256").update(segment.body).digest("hex"));
    const lines = Buffer.from(segment.body).toString("utf8").trimEnd().split("\n");
    const parsed = lines.map((line) => JSON.parse(line) as AuditRecord);
    expect(parsed).toEqual(records);
    expect(verifyChain(tenantId, parsed)).toEqual({ valid: true, records: 10 });
  });

  it("links a later segment to the previous segment's last hash", () => {
    const records = chain(20);
    expect(buildSegment(tenantId, records.slice(10), 11, records[9]?.hash ?? "").firstSeq).toBe(11);
    expect(() => buildSegment(tenantId, records.slice(10), 11, genesisHash)).toThrow(new SealIntegrityError("prev_hash_mismatch"));
  });

  it("refuses a tampered record, a gap, another tenant's record and an empty segment", () => {
    const records = chain(10);
    const tampered = records.map((record) => (record.seq === 5 ? { ...record, payload: { attempt: 99 } } : record));
    expect(() => buildSegment(tenantId, tampered, 1, genesisHash)).toThrow(new SealIntegrityError("hash_mismatch"));
    expect(() => buildSegment(tenantId, records.filter((record) => record.seq !== 4), 1, genesisHash)).toThrow(new SealIntegrityError("gap_or_reorder"));
    expect(() => buildSegment(tenantId, chain(10, otherTenant), 1, genesisHash)).toThrow(new SealIntegrityError("wrong_tenant"));
    expect(() => buildSegment(tenantId, [], 1, genesisHash)).toThrow(new SealIntegrityError("empty"));
  });
});

describe("checkLock", () => {
  const now = new Date("2027-01-02T12:00:00.000Z");
  const retainUntil = new Date(now.getTime() + day);
  const good = { bucket: { versioningEnabled: true, objectLockEnabled: true }, sha256Base64: "abc=", lockMode: "GOVERNANCE" as const, retainUntil, now };
  const object = { sha256Base64: "abc=", lockMode: "GOVERNANCE" as const, retainUntil };
  it("verifies only when every bucket and object check passes", () => {
    expect(checkLock({ ...good, object })).toEqual({ verified: true, lockMode: "GOVERNANCE", retainUntil });
    expect(checkLock({ ...good, object: { ...object, lockMode: "COMPLIANCE" } })).toMatchObject({ verified: true, lockMode: "COMPLIANCE" });
  });
  it.each([
    ["versioning_off", { ...good, bucket: { versioningEnabled: false, objectLockEnabled: true }, object }],
    ["object_lock_off", { ...good, bucket: { versioningEnabled: true, objectLockEnabled: false }, object }],
    ["object_missing", { ...good, object: undefined }],
    ["checksum_mismatch", { ...good, object: { ...object, sha256Base64: "other=" } }],
    ["no_lock_on_object", { ...good, object: { sha256Base64: "abc=" } }],
    ["mode_weaker", { ...good, lockMode: "COMPLIANCE" as const, object }],
    ["retention_too_short", { ...good, object: { ...object, retainUntil: new Date(retainUntil.getTime() - 60_000) } }],
    ["retention_too_short", { ...good, now: new Date(retainUntil.getTime() + 1), object }],
  ])("refuses with %s", (reason, input) => {
    expect(checkLock(input)).toEqual({ verified: false, reason });
  });
});

describe("SealService", () => {
  it("seals full segments with a lock and checksum, verifies them and audits each step; a partial segment waits", async () => {
    const records = chain(25);
    const { service, store, ledger, audit, clock } = build(records);
    expect(await service.sealTenant(context)).toEqual({ sealed: 2, verified: 2 });
    const rows = await ledger.list(context);
    expect(rows.map((row) => [row.segmentNo, row.firstSeq, row.lastSeq, row.status])).toEqual([
      [1, 1, 10, "lock_verified"],
      [2, 11, 20, "lock_verified"],
    ]);
    expect(rows[1]?.lastHash).toBe(records[19]?.hash);
    expect(rows[0]?.objectKey).toBe(segmentKey(context.tenantRef, { segmentNo: 1, firstSeq: 1, lastSeq: 10 }));
    expect(store.puts[0]).toMatchObject({ lockMode: "GOVERNANCE", retainUntil: new Date(clock.now().getTime() + day) });
    expect(store.puts[0]?.sha256Base64).toBe(Buffer.from(rows[0]?.contentSha256 ?? "", "hex").toString("base64"));
    expect(audit.appended.map((event) => event.eventKey)).toEqual(["seal.1", "lock.1", "seal.2", "lock.2"]);
    for (const event of audit.appended) expect(() => validateAuditAppend(event)).not.toThrow();
    expect(await service.sealTenant(context)).toEqual({ sealed: 0, verified: 0 });
  });

  it("seals the remaining records as one segment when asked for a partial seal", async () => {
    const { service, ledger } = build(chain(25));
    await service.sealTenant(context);
    expect(await service.sealTenant(context, { partial: true })).toEqual({ sealed: 1, verified: 1 });
    expect((await ledger.list(context)).map((row) => [row.firstSeq, row.lastSeq])).toEqual([
      [1, 10],
      [11, 20],
      [21, 25],
    ]);
  });

  it("keeps segments as uploaded, not immutable, until the bucket checks pass, then verifies them on a later run", async () => {
    const store = new FakeSealStore();
    store.bucket = { versioningEnabled: true, objectLockEnabled: false };
    const { service, ledger, audit } = build(chain(10), { store });
    expect(await service.sealTenant(context)).toEqual({ sealed: 1, verified: 0 });
    expect((await ledger.list(context))[0]?.status).toBe("uploaded");
    expect(audit.appended.map((event) => event.eventKey)).toEqual(["seal.1"]);
    store.bucket = { versioningEnabled: true, objectLockEnabled: true };
    expect(await service.sealTenant(context)).toEqual({ sealed: 0, verified: 1 });
    expect((await ledger.list(context))[0]?.status).toBe("lock_verified");
  });

  it("never verifies an object stored without a lock", async () => {
    const store = new FakeSealStore();
    store.ignoreLock = true;
    const { service, ledger } = build(chain(10), { store });
    await service.sealTenant(context);
    await service.sealTenant(context);
    expect((await ledger.list(context))[0]?.status).toBe("uploaded");
  });

  it("accepts an identical object left by a crashed run and refuses a different one under the same key", async () => {
    const records = chain(10);
    const segment = buildSegment(tenantId, records, 1, genesisHash);
    const key = segmentKey(context.tenantRef, { segmentNo: 1, firstSeq: 1, lastSeq: 10 });
    const same = new FakeSealStore();
    await same.put({ key, body: segment.body, sha256Base64: segment.sha256Base64, lockMode: "GOVERNANCE", retainUntil: new Date("2027-01-03T11:00:00.000Z") });
    const first = build(records, { store: same });
    expect(await first.service.sealTenant(context)).toEqual({ sealed: 1, verified: 1 });
    expect(same.objects.size).toBe(1);
    expect((await first.ledger.list(context))[0]?.retainUntil).toEqual(new Date("2027-01-03T11:00:00.000Z"));

    const different = new FakeSealStore();
    await different.put({ key, body: Buffer.from("x"), sha256Base64: "eA==", lockMode: "GOVERNANCE", retainUntil: new Date("2027-01-03T11:00:00.000Z") });
    const second = build(records, { store: different });
    await expect(second.service.sealTenant(context)).rejects.toEqual(new SealIntegrityError("stored_object_differs"));
    expect(await second.ledger.list(context)).toEqual([]);
  });

  it("refuses to export a chain that does not verify", async () => {
    const records = chain(10).map((record) => (record.seq === 3 ? { ...record, actor: "tok_FORGEDACTOR00000001" } : record));
    const { service, store, ledger } = build(records);
    await expect(service.sealTenant(context)).rejects.toEqual(new SealIntegrityError("hash_mismatch"));
    expect(store.puts).toEqual([]);
    expect(await ledger.list(context)).toEqual([]);
  });

  it("does nothing for a tenant whose region has no bucket", async () => {
    const { service, store } = build(chain(10), { regions: ["EU"] });
    expect(await service.sealTenant(context)).toEqual({ sealed: 0, verified: 0, skipped: "no_bucket" });
    expect(store.puts).toEqual([]);
  });

  it("requires COMPLIANCE on the object when COMPLIANCE is configured", async () => {
    const store = new FakeSealStore();
    const { service, ledger } = build(chain(10), { store, lockMode: "COMPLIANCE" });
    await service.sealTenant(context);
    expect(store.puts[0]?.lockMode).toBe("COMPLIANCE");
    expect((await ledger.list(context))[0]).toMatchObject({ status: "lock_verified", lockMode: "COMPLIANCE" });
  });
});
