// T-022 integration: hash-chained audit store and verifier against the local PostgreSQL (decision 0003).
// Tampering is done through the owner connection, which bypasses RLS in the local superuser setup, to
// simulate someone editing the database directly. Runs only when SENTINEL_TEST_DATABASE_URL is set.
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { ValidationError } from "../../src/errors/index.js";
import { PostgresAuditStore } from "../../src/persistence/audit.js";
import { formatVerification, verifyAllTenants } from "../../src/persistence/audit-verify.js";
import { TenantDatabase } from "../../src/persistence/db.js";
import { runMigrations } from "../../src/persistence/migrate.js";
import { PostgresSegmentLedger } from "../../src/persistence/seal.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const adminUrl = process.env["SENTINEL_TEST_DATABASE_URL"];
const testDatabase = "sentinelvoice_test_audit";
const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const configA = parseTenantConfig(demoTenantConfig());
const configB = parseTenantConfig(demoTenantConfigB());
const tenantA = issueTenantContext({ tenantId: configA.tenant_id, tenantRef: configA.tenant_ref, region: configA.region, correlationId });
const tenantB = issueTenantContext({ tenantId: configB.tenant_id, tenantRef: configB.tenant_ref, region: configB.region, correlationId });
const callA = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";

function urlFor(database: string, user?: string): string {
  const parsed = new URL(adminUrl ?? "postgresql://localhost/x");
  parsed.pathname = `/${database}`;
  if (user !== undefined) parsed.username = user;
  return parsed.toString();
}

const event = (eventType: string, eventKey: string, payload: Record<string, string | number | boolean> = {}) => ({
  callId: callA,
  eventType,
  eventKey,
  actor: "system",
  payload,
});

describe.skipIf(adminUrl === undefined)("PostgresAuditStore (integration)", () => {
  let ownerPool: pg.Pool;
  let servicePool: pg.Pool;
  let database: TenantDatabase;
  let store: PostgresAuditStore;
  const clock = new FakeClock("2027-01-02T10:00:00.123Z");

  beforeAll(async () => {
    const bootstrap = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await bootstrap.query(`DROP DATABASE IF EXISTS ${testDatabase} WITH (FORCE)`);
    await bootstrap.query(`CREATE DATABASE ${testDatabase}`);
    await bootstrap.end();
    ownerPool = new pg.Pool({ connectionString: urlFor(testDatabase), max: 2 });
    await runMigrations(ownerPool, join(process.cwd(), "db", "migrations"));
    for (const config of [configA, configB]) {
      await ownerPool.query("INSERT INTO tenants (tenant_id, tenant_ref, twilio_account_sid, region, config) VALUES ($1, $2, $3, $4, $5)", [
        config.tenant_id,
        config.tenant_ref,
        config.twilio_account_sid,
        config.region,
        JSON.stringify(config),
      ]);
    }
    servicePool = new pg.Pool({ connectionString: urlFor(testDatabase, "sentinel_app"), max: 8 });
    database = new TenantDatabase(servicePool);
    store = new PostgresAuditStore(database, clock);
  });

  afterAll(async () => {
    await servicePool.end();
    await ownerPool.end();
  });

  it("appends linked records and verifies them", async () => {
    const first = await store.append(tenantA, event("call_start", "1"));
    clock.advance(1000);
    const second = await store.append(tenantA, event("consent", "1", { method: "dtmf" }));
    await store.append(tenantB, event("call_start", "1"));
    expect([first.seq, second.seq]).toEqual([1, 2]);
    expect(await store.verify(tenantA)).toEqual({ valid: true, records: 2 });
    expect(await store.verify(tenantB)).toEqual({ valid: true, records: 1 });
  });

  it("stores a repeated event once", async () => {
    const again = await store.append(tenantA, event("call_start", "1"));
    expect(again.seq).toBe(1);
    expect(await store.verify(tenantA)).toEqual({ valid: true, records: 2 });
  });

  it("serializes concurrent appends into one unbroken chain", async () => {
    await Promise.all(Array.from({ length: 10 }, (_, index) => store.append(tenantA, event("auth_fail", `attempt-${String(index + 1)}`, { attempt: index + 1 }))));
    expect(await store.verify(tenantA)).toEqual({ valid: true, records: 12 });
  });

  it("rejects personal data before touching the database", async () => {
    await expect(store.append(tenantA, event("consent", "2", { note: "Jane Doe agreed" }))).rejects.toBeInstanceOf(ValidationError);
    expect(await store.verify(tenantA)).toEqual({ valid: true, records: 12 });
  });

  it("verifies every tenant through the CLI function", async () => {
    const results = await verifyAllTenants(ownerPool, database, clock, correlationId);
    const report = formatVerification(results);
    expect(report.exitCode).toBe(0);
    expect(report.text).toContain("2 tenant chain(s) valid");
    expect(report.text).not.toContain(tenantA.tenantId);
  });

  it("detects a payload edited directly in the database", async () => {
    await ownerPool.query("UPDATE audit_log SET payload = '{\"method\":\"voice\"}' WHERE tenant_id = $1 AND seq = 2", [tenantA.tenantId]);
    expect(await store.verifyDetailed(tenantA)).toEqual({ valid: false, brokenAtSeq: 2, reason: "hash_mismatch" });
    const report = formatVerification(await verifyAllTenants(ownerPool, database, clock, correlationId));
    expect(report.exitCode).toBe(1);
    expect(report.text).toContain(`BROKEN  ${tenantA.tenantRef} at_seq=2 reason=hash_mismatch`);
    await ownerPool.query("UPDATE audit_log SET payload = '{\"method\":\"dtmf\"}' WHERE tenant_id = $1 AND seq = 2", [tenantA.tenantId]);
    expect((await store.verify(tenantA)).valid).toBe(true);
  });

  it("detects a deleted record", async () => {
    await ownerPool.query("DELETE FROM audit_log WHERE tenant_id = $1 AND seq = 5", [tenantA.tenantId]);
    expect(await store.verifyDetailed(tenantA)).toEqual({ valid: false, brokenAtSeq: 5, reason: "gap_or_reorder" });
  });

  it("detects reordered records", async () => {
    // Swap seq 3 and 4 in three steps (the primary key is not deferrable).
    await ownerPool.query("UPDATE audit_log SET seq = 1000 WHERE tenant_id = $1 AND seq = 3", [tenantA.tenantId]);
    await ownerPool.query("UPDATE audit_log SET seq = 3 WHERE tenant_id = $1 AND seq = 4", [tenantA.tenantId]);
    await ownerPool.query("UPDATE audit_log SET seq = 4 WHERE tenant_id = $1 AND seq = 1000", [tenantA.tenantId]);
    const result = await store.verifyDetailed(tenantA);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.brokenAtSeq).toBe(3);
  });

  it("leaves other tenants' chains valid", async () => {
    expect(await store.verify(tenantB)).toEqual({ valid: true, records: 1 });
  });

  // Threat-model F-06: removing the newest sealed records, or the whole chain, is detected through the ledger.
  it("detects removal of the newest sealed records and of the whole chain", async () => {
    const ledger = new PostgresSegmentLedger(database);
    for (let index = 2; index <= 4; index += 1) await store.append(tenantB, event("auth_fail", `b-${String(index)}`, { attempt: index }));
    const sealed = await store.readRecords(tenantB, 1, 100);
    const last = sealed.at(-1);
    if (last === undefined) throw new Error("no records");
    await ledger.insert(tenantB, {
      segmentNo: 1,
      firstSeq: 1,
      lastSeq: last.seq,
      lastHash: last.hash,
      contentSha256: "c".repeat(64),
      bucketRegion: "US",
      objectKey: "audit/segment-1.jsonl",
      status: "uploaded",
      lockMode: "GOVERNANCE",
      retainUntil: new Date("2034-01-01T00:00:00.000Z"),
      createdAt: clock.now(),
    });
    const seals = (await ledger.list(tenantB)).map((segment) => ({ lastSeq: segment.lastSeq, lastHash: segment.lastHash }));
    expect(await store.verifyAnchored(tenantB, seals)).toEqual({ valid: true, records: 4, unsealedRecords: 0 });
    await store.append(tenantB, event("auth_fail", "b-5", { attempt: 5 }));
    expect(await store.verifyAnchored(tenantB, seals)).toEqual({ valid: true, records: 5, unsealedRecords: 1 });

    await ownerPool.query("DELETE FROM audit_log WHERE tenant_id = $1 AND seq >= 4", [tenantB.tenantId]);
    expect(await store.verify(tenantB)).toEqual({ valid: true, records: 3 });
    expect(await store.verifyAnchored(tenantB, seals)).toEqual({ valid: false, brokenAtSeq: 4, reason: "sealed_record_missing" });
    const report = formatVerification(await verifyAllTenants(ownerPool, database, clock, correlationId));
    expect(report.text).toContain(`BROKEN  ${tenantB.tenantRef} at_seq=4 reason=sealed_record_missing`);

    await ownerPool.query("DELETE FROM audit_log WHERE tenant_id = $1", [tenantB.tenantId]);
    expect(await store.verify(tenantB)).toEqual({ valid: true, records: 0 });
    expect(await store.verifyAnchored(tenantB, seals)).toEqual({ valid: false, brokenAtSeq: 1, reason: "sealed_record_missing" });
  });
});
