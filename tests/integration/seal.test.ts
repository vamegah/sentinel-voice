// T-045 integration tests on a real local PostgreSQL: the audit_segments table (migration 0005) and a seal of
// the stored audit chain through a fake object store (no AWS). They run only when SENTINEL_TEST_DATABASE_URL
// points at the local owner connection; default `npm test` skips them. Data is synthetic.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemClock } from "../../src/adapters/system/clock.js";
import { createLogger } from "../../src/observability/log.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { PostgresSegmentLedger, SealService } from "../../src/persistence/seal.js";
import type { BucketLockState, SealedObjectInfo, SealPut, SealPutResult, SealStorePort } from "../../src/ports/seal-store.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_seal";
const migrations = join(process.cwd(), "db", "migrations");
function withDatabase(url: string, database: string, user?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}
const correlationId = "6c7d8e9f-0a1b-4c2d-9e3f-4a5b6c7d8e9f";
const configA = parseTenantConfig(demoTenantConfig());
const configB = parseTenantConfig(demoTenantConfigB());
const contextA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const contextB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });

class LockingStore implements SealStorePort {
  readonly objects = new Map<string, SealPut>();
  put(object: SealPut): Promise<SealPutResult> {
    if (this.objects.has(object.key)) return Promise.resolve({ alreadyExists: true });
    this.objects.set(object.key, object);
    return Promise.resolve({ alreadyExists: false, versionId: "v1" });
  }
  head(key: string): Promise<SealedObjectInfo | undefined> {
    const stored = this.objects.get(key);
    return Promise.resolve(stored === undefined ? undefined : { versionId: "v1", sha256Base64: stored.sha256Base64, lockMode: stored.lockMode, retainUntil: stored.retainUntil });
  }
  bucketLockState(): Promise<BucketLockState> {
    return Promise.resolve({ versioningEnabled: true, objectLockEnabled: true });
  }
}

describe.skipIf(adminUrl === undefined)("sealed audit segments on PostgreSQL (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;
  let audit: PostgresAuditStore;
  let ledger: PostgresSegmentLedger;

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase), max: 2 });
    await runMigrations(ownerPool, migrations);
    for (const config of [configA, configB]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: withDatabase(adminUrl ?? "", testDatabase, "sentinel_app"), max: 4 });
    database = new TenantDatabase(servicePool);
    audit = new PostgresAuditStore(database, systemClock);
    ledger = new PostgresSegmentLedger(database);
  });
  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  it("seals the stored chain: the segment's last hash and range match audit_log, and the row is lock-verified", async () => {
    for (let index = 0; index < 12; index += 1) {
      await audit.append(contextA, { eventType: "config_change", eventKey: `change.${String(index)}`, actor: "system", payload: { attempt: index } });
    }
    const store = new LockingStore();
    const service = new SealService({
      ledger,
      records: audit,
      storeFor: () => store,
      audit,
      clock: systemClock,
      logger: createLogger({ level: "error", clock: systemClock, sink: () => undefined }),
      settings: { segmentSize: 10, lockMode: "GOVERNANCE", lockDays: 1 },
    });
    expect(await service.sealTenant(contextA)).toEqual({ sealed: 1, verified: 1 });
    const rows = await ledger.list(contextA);
    expect(rows).toHaveLength(1);
    const chainHash = await database.withTenant(contextA, (client) =>
      client.query<{ hash: string }>("SELECT hash FROM audit_log WHERE tenant_id = $1 AND seq = 10", [contextA.tenantId]),
    );
    expect(rows[0]).toMatchObject({ segmentNo: 1, firstSeq: 1, lastSeq: 10, lastHash: chainHash.rows[0]?.hash, status: "lock_verified", lockMode: "GOVERNANCE", bucketRegion: "US" });
    expect((await audit.verify(contextA)).valid).toBe(true);
    // The seal and lock events were appended to the chain after the sealed range.
    const events = await database.withTenant(contextA, (client) =>
      client.query<{ event_key: string }>("SELECT event_key FROM audit_log WHERE tenant_id = $1 AND event_type = 'export' ORDER BY seq", [contextA.tenantId]),
    );
    expect(events.rows.map((row) => row.event_key)).toEqual(["seal.1", "lock.1"]);
  });

  it("keeps segment rows inside their tenant, refuses a second row with the same number and gives no delete", async () => {
    expect(await ledger.list(contextB)).toEqual([]);
    const existing = (await ledger.list(contextA))[0];
    expect(existing).toBeDefined();
    if (existing === undefined) return;
    expect(await ledger.insert(contextA, { ...existing, status: "uploaded" })).toBe(false);
    await expect(
      database.withTenant(contextA, (client) => client.query("DELETE FROM audit_segments WHERE tenant_id = $1", [contextA.tenantId])),
    ).rejects.toThrow(/permission denied/);
    await expect(
      database.withTenant(contextB, (client) =>
        client.query(
          "INSERT INTO audit_segments (tenant_id, segment_no, first_seq, last_seq, last_hash, content_sha256, bucket_region, object_key, status, lock_mode, retain_until, created_at) VALUES ($1, 1, 1, 1, $2, $2, 'US', 'k', 'uploaded', 'GOVERNANCE', now(), now())",
          [contextA.tenantId, "a".repeat(64)],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("rejects a lock_verified row without lock details", async () => {
    await expect(
      database.withTenant(contextB, (client) =>
        client.query(
          "INSERT INTO audit_segments (tenant_id, segment_no, first_seq, last_seq, last_hash, content_sha256, bucket_region, object_key, status, created_at) VALUES ($1, 1, 1, 1, $2, $2, 'US', 'k', 'lock_verified', now())",
          [contextB.tenantId, "a".repeat(64)],
        ),
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
