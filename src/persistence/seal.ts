// Sealed audit segments (T-045; requirements 4.4 and 6 Audit & Compliance; design Audit; D-06; decision 0008).
// A tenant's audit chain is cut into segments of a fixed record count. Each segment is checked against the
// chain before export: consecutive sequence numbers, every record's hash recomputed, and the first record
// linked to the last hash of the previous segment (or the genesis hash). The segment is written as JSON lines
// (the records' canonical JSON; tokens and hashes only, D-05) to the bucket of the tenant's own region, with
// an Object Lock mode and retain-until date, a SHA-256 checksum and If-None-Match.
// A segment is called immutable only when its row is lock_verified: the bucket's versioning and Object Lock
// configuration and the object's own lock mode, retain-until date and checksum were read back and matched.
import { createHash } from "node:crypto";
import { canonicalJson, computeAuditHash, genesisHash, type AuditRecord } from "../domain/audit-chain.js";
import { errorFields, type Logger } from "../observability/log.js";
import type { ClockPort } from "../ports/clock.js";
import type { BucketLockState, LockMode, SealedObjectInfo, SealStorePort } from "../ports/seal-store.js";
import type { AuditPort } from "../ports/services.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import type { Region } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";
import type { TenantDatabase } from "./db.js";

export class SealIntegrityError extends Error {
  constructor(readonly reason: "empty" | "gap_or_reorder" | "prev_hash_mismatch" | "hash_mismatch" | "wrong_tenant" | "stored_object_differs") {
    super(`audit segment refused: ${reason}`);
    this.name = "SealIntegrityError";
  }
}

export interface BuiltSegment {
  readonly body: Uint8Array;
  readonly sha256Hex: string;
  readonly sha256Base64: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly lastHash: string;
}

/** Checks the records against the chain and builds the segment file. Throws SealIntegrityError. */
export function buildSegment(tenantId: string, records: readonly AuditRecord[], expectedFirstSeq: number, previousLastHash: string): BuiltSegment {
  const first = records[0];
  const last = records.at(-1);
  if (first === undefined || last === undefined) throw new SealIntegrityError("empty");
  let expectedSeq = expectedFirstSeq;
  let expectedPrev = previousLastHash;
  for (const record of records) {
    if (record.tenant_id !== tenantId) throw new SealIntegrityError("wrong_tenant");
    if (record.seq !== expectedSeq) throw new SealIntegrityError("gap_or_reorder");
    if (record.prev_hash !== expectedPrev) throw new SealIntegrityError("prev_hash_mismatch");
    const { hash: storedHash, ...unhashed } = record;
    if (computeAuditHash(unhashed) !== storedHash) throw new SealIntegrityError("hash_mismatch");
    expectedSeq += 1;
    expectedPrev = storedHash;
  }
  const body = Buffer.from(`${records.map((record) => canonicalJson(record)).join("\n")}\n`, "utf8");
  const digest = createHash("sha256").update(body).digest();
  return { body, sha256Hex: digest.toString("hex"), sha256Base64: digest.toString("base64"), firstSeq: first.seq, lastSeq: last.seq, lastHash: last.hash };
}

export type LockCheck =
  | { readonly verified: true; readonly lockMode: LockMode; readonly retainUntil: Date }
  | {
      readonly verified: false;
      readonly reason: "versioning_off" | "object_lock_off" | "object_missing" | "no_lock_on_object" | "mode_weaker" | "retention_too_short" | "checksum_mismatch";
    };

/**
 * Decides whether a stored segment may be called immutable. Requires bucket versioning, bucket Object Lock,
 * the object's checksum equal to ours, a lock mode at least as strong as configured (COMPLIANCE counts for
 * GOVERNANCE), and a retain-until date no earlier than the one recorded and still in the future.
 */
export function checkLock(input: {
  readonly bucket: BucketLockState;
  readonly object: SealedObjectInfo | undefined;
  readonly sha256Base64: string;
  readonly lockMode: LockMode;
  readonly retainUntil: Date;
  readonly now: Date;
}): LockCheck {
  if (!input.bucket.versioningEnabled) return { verified: false, reason: "versioning_off" };
  if (!input.bucket.objectLockEnabled) return { verified: false, reason: "object_lock_off" };
  const object = input.object;
  if (object === undefined) return { verified: false, reason: "object_missing" };
  if (object.sha256Base64 !== input.sha256Base64) return { verified: false, reason: "checksum_mismatch" };
  if (object.lockMode === undefined || object.retainUntil === undefined) return { verified: false, reason: "no_lock_on_object" };
  if (input.lockMode === "COMPLIANCE" && object.lockMode !== "COMPLIANCE") return { verified: false, reason: "mode_weaker" };
  if (object.retainUntil.getTime() + 1000 < input.retainUntil.getTime() || object.retainUntil.getTime() <= input.now.getTime()) {
    return { verified: false, reason: "retention_too_short" };
  }
  return { verified: true, lockMode: object.lockMode, retainUntil: object.retainUntil };
}

export interface SegmentRow {
  readonly segmentNo: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly lastHash: string;
  readonly contentSha256: string;
  readonly bucketRegion: Region;
  readonly objectKey: string;
  readonly versionId?: string;
  readonly status: "uploaded" | "lock_verified";
  /** Requested (uploaded) or read back (lock_verified). */
  readonly lockMode: LockMode;
  readonly retainUntil: Date;
  readonly createdAt: Date;
  readonly verifiedAt?: Date;
}

export interface SegmentLedgerPort {
  last(context: TenantContext): Promise<SegmentRow | undefined>;
  unverified(context: TenantContext, limit: number): Promise<readonly SegmentRow[]>;
  /** Returns false if the segment number is already recorded. */
  insert(context: TenantContext, row: SegmentRow): Promise<boolean>;
  markVerified(context: TenantContext, segmentNo: number, lock: { lockMode: LockMode; retainUntil: Date; verifiedAt: Date }): Promise<void>;
  list(context: TenantContext): Promise<readonly SegmentRow[]>;
}

interface SegmentDbRow {
  segment_no: number;
  first_seq: string;
  last_seq: string;
  last_hash: string;
  content_sha256: string;
  bucket_region: Region;
  object_key: string;
  version_id: string | null;
  status: "uploaded" | "lock_verified";
  lock_mode: LockMode;
  retain_until: Date;
  created_at: Date;
  verified_at: Date | null;
}
const segmentColumns =
  "segment_no, first_seq, last_seq, last_hash, content_sha256, bucket_region, object_key, version_id, status, lock_mode, retain_until, created_at, verified_at";
function toSegment(row: SegmentDbRow): SegmentRow {
  return {
    segmentNo: row.segment_no,
    firstSeq: Number(row.first_seq),
    lastSeq: Number(row.last_seq),
    lastHash: row.last_hash,
    contentSha256: row.content_sha256,
    bucketRegion: row.bucket_region,
    objectKey: row.object_key,
    ...(row.version_id === null ? {} : { versionId: row.version_id }),
    status: row.status,
    lockMode: row.lock_mode,
    retainUntil: row.retain_until,
    createdAt: row.created_at,
    ...(row.verified_at === null ? {} : { verifiedAt: row.verified_at }),
  };
}

/** audit_segments (migration 0005), always under the tenant's context. */
export class PostgresSegmentLedger implements SegmentLedgerPort {
  constructor(private readonly database: TenantDatabase) {}

  async last(context: TenantContext): Promise<SegmentRow | undefined> {
    const rows = await this.query(context, `SELECT ${segmentColumns} FROM audit_segments WHERE tenant_id = $1 ORDER BY segment_no DESC LIMIT 1`, []);
    return rows[0];
  }

  async unverified(context: TenantContext, limit: number): Promise<readonly SegmentRow[]> {
    return await this.query(context, `SELECT ${segmentColumns} FROM audit_segments WHERE tenant_id = $1 AND status = 'uploaded' ORDER BY segment_no LIMIT $2`, [limit]);
  }

  async list(context: TenantContext): Promise<readonly SegmentRow[]> {
    return await this.query(context, `SELECT ${segmentColumns} FROM audit_segments WHERE tenant_id = $1 ORDER BY segment_no`, []);
  }

  async insert(context: TenantContext, row: SegmentRow): Promise<boolean> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query(
        `INSERT INTO audit_segments (tenant_id, segment_no, first_seq, last_seq, last_hash, content_sha256, bucket_region, object_key, version_id, status,
           lock_mode, retain_until, created_at, verified_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT DO NOTHING`,
        [
          context.tenantId,
          row.segmentNo,
          row.firstSeq,
          row.lastSeq,
          row.lastHash,
          row.contentSha256,
          row.bucketRegion,
          row.objectKey,
          row.versionId ?? null,
          row.status,
          row.lockMode,
          row.retainUntil,
          row.createdAt,
          row.verifiedAt ?? null,
        ],
      );
      return result.rowCount === 1;
    });
  }

  async markVerified(context: TenantContext, segmentNo: number, lock: { lockMode: LockMode; retainUntil: Date; verifiedAt: Date }): Promise<void> {
    await this.database.withTenant(context, async (client) => {
      await client.query(
        "UPDATE audit_segments SET status = 'lock_verified', lock_mode = $3, retain_until = $4, verified_at = $5 WHERE tenant_id = $1 AND segment_no = $2",
        [context.tenantId, segmentNo, lock.lockMode, lock.retainUntil, lock.verifiedAt],
      );
    });
  }

  private async query(context: TenantContext, text: string, values: readonly unknown[]): Promise<SegmentRow[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<SegmentDbRow>(text, [context.tenantId, ...values]);
      return result.rows.map(toSegment);
    });
  }
}

export interface SealSettings {
  readonly segmentSize: number;
  readonly lockMode: LockMode;
  readonly lockDays: number;
}

export interface SealDependencies {
  readonly ledger: SegmentLedgerPort;
  readonly records: { readRecords(context: TenantContext, fromSeq: number, limit: number): Promise<readonly AuditRecord[]> };
  /** The store for a tenant region, or undefined when that region has no bucket configured. */
  readonly storeFor: (region: Region) => SealStorePort | undefined;
  readonly audit: AuditPort;
  readonly clock: ClockPort;
  readonly logger: Logger;
  readonly settings: SealSettings;
  /** Every tenant (list_tenants, decision 0006). Needed by runOnce only. */
  readonly tenants?: () => Promise<readonly ResolvedTenant[]>;
}

export interface SealTenantResult {
  readonly sealed: number;
  readonly verified: number;
  readonly skipped?: "no_bucket";
}

const day = 86_400_000;
const maxSegmentsPerRun = 10;

export function segmentKey(tenantRef: string, segment: { segmentNo: number; firstSeq: number; lastSeq: number }): string {
  return `audit/${tenantRef}/${String(segment.segmentNo).padStart(8, "0")}-${String(segment.firstSeq)}-${String(segment.lastSeq)}.jsonl`;
}

export class SealService {
  constructor(private readonly deps: SealDependencies) {}

  /**
   * Verifies the locks of uploaded segments, then seals full segments (at most 10 per run). With partial,
   * it seals one segment from the records there are, even if fewer than the segment size (operator use).
   */
  async sealTenant(context: TenantContext, options: { partial?: boolean } = {}): Promise<SealTenantResult> {
    const store = this.deps.storeFor(context.region);
    if (store === undefined) return { sealed: 0, verified: 0, skipped: "no_bucket" };
    let verified = 0;
    for (const row of await this.deps.ledger.unverified(context, 20)) {
      if (await this.verify(context, store, row)) verified += 1;
    }
    let sealed = 0;
    while (sealed < maxSegmentsPerRun) {
      const previous = await this.deps.ledger.last(context);
      const fromSeq = previous === undefined ? 1 : previous.lastSeq + 1;
      const records = await this.deps.records.readRecords(context, fromSeq, this.deps.settings.segmentSize);
      if (records.length === 0 || (records.length < this.deps.settings.segmentSize && options.partial !== true)) break;
      const segment = buildSegment(context.tenantId, records, fromSeq, previous?.lastHash ?? genesisHash);
      const segmentNo = (previous?.segmentNo ?? 0) + 1;
      const row = await this.upload(context, store, segmentNo, segment);
      sealed += 1;
      if (await this.verify(context, store, row)) verified += 1;
      if (options.partial === true) break;
    }
    return { sealed, verified };
  }

  /** One pass over every tenant. Never throws; a failing tenant is logged and the others still run. */
  async runOnce(): Promise<{ tenants: number; failed: number; sealed: number }> {
    const totals = { tenants: 0, failed: 0, sealed: 0 };
    if (this.deps.tenants === undefined) return totals;
    let tenants: readonly ResolvedTenant[];
    try {
      tenants = await this.deps.tenants();
    } catch (error) {
      this.deps.logger.error("audit_seal.tenants_failed", errorFields(error));
      return totals;
    }
    for (const tenant of tenants) {
      try {
        const result = await this.sealTenant(tenant.context);
        if (result.skipped === undefined) totals.tenants += 1;
        totals.sealed += result.sealed;
      } catch (error) {
        totals.failed += 1;
        this.deps.logger.error("audit_seal.failed", {
          tenant_ref: tenant.context.tenantRef,
          ...(error instanceof SealIntegrityError ? { reason_code: error.reason } : {}),
          ...errorFields(error),
        });
      }
    }
    return totals;
  }

  private async upload(context: TenantContext, store: SealStorePort, segmentNo: number, segment: BuiltSegment): Promise<SegmentRow> {
    const now = this.deps.clock.now();
    const key = segmentKey(context.tenantRef, { segmentNo, firstSeq: segment.firstSeq, lastSeq: segment.lastSeq });
    let retainUntil = new Date(now.getTime() + this.deps.settings.lockDays * day);
    let lockMode = this.deps.settings.lockMode;
    const put = await store.put({ key, body: segment.body, sha256Base64: segment.sha256Base64, lockMode, retainUntil });
    let versionId = put.versionId;
    if (put.alreadyExists) {
      // An earlier run wrote this key and stopped before recording it. Accept it only if it is the same file.
      const existing = await store.head(key);
      if (existing?.sha256Base64 !== segment.sha256Base64) throw new SealIntegrityError("stored_object_differs");
      versionId = existing.versionId;
      if (existing.retainUntil !== undefined) retainUntil = existing.retainUntil;
      if (existing.lockMode !== undefined) lockMode = existing.lockMode;
    }
    const row: SegmentRow = {
      segmentNo,
      firstSeq: segment.firstSeq,
      lastSeq: segment.lastSeq,
      lastHash: segment.lastHash,
      contentSha256: segment.sha256Hex,
      bucketRegion: context.region,
      objectKey: key,
      ...(versionId === undefined ? {} : { versionId }),
      status: "uploaded",
      lockMode,
      retainUntil,
      createdAt: now,
    };
    await this.deps.ledger.insert(context, row);
    await this.deps.audit.append(context, {
      eventType: "export",
      eventKey: `seal.${String(segmentNo)}`,
      actor: "system",
      payload: {
        segment_no: segmentNo,
        first_seq: segment.firstSeq,
        last_seq: segment.lastSeq,
        content_sha256: segment.sha256Hex,
        bucket_region: context.region,
      },
    });
    this.deps.logger.info("audit_seal.uploaded", { tenant_ref: context.tenantRef, count: segment.lastSeq - segment.firstSeq + 1 });
    return row;
  }

  private async verify(context: TenantContext, store: SealStorePort, row: SegmentRow): Promise<boolean> {
    const now = this.deps.clock.now();
    const check = checkLock({
      bucket: await store.bucketLockState(),
      object: await store.head(row.objectKey),
      sha256Base64: Buffer.from(row.contentSha256, "hex").toString("base64"),
      lockMode: this.deps.settings.lockMode,
      retainUntil: row.retainUntil,
      now,
    });
    if (!check.verified) {
      this.deps.logger.warn("audit_seal.lock_not_verified", { tenant_ref: context.tenantRef, reason_code: check.reason });
      return false;
    }
    await this.deps.ledger.markVerified(context, row.segmentNo, { lockMode: check.lockMode, retainUntil: check.retainUntil, verifiedAt: now });
    await this.deps.audit.append(context, {
      eventType: "export",
      eventKey: `lock.${String(row.segmentNo)}`,
      actor: "system",
      payload: { segment_no: row.segmentNo, lock_verified: true, lock_mode: check.lockMode },
    });
    return true;
  }
}

/** Runs the seal pass every intervalMs without overlapping runs. Returns a stop function. */
export function startSealLoop(service: SealService, intervalMs: number): () => Promise<void> {
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running !== undefined) return;
    running = service.runOnce().finally(() => {
      running = undefined;
    });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
