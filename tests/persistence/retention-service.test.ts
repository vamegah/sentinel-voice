// T-044 unit tests for RetentionService with fakes (no database): one tenant failing does not stop the
// others, audit events pass the audit contract validation, and nothing is deleted before authorization.
import { describe, expect, it } from "vitest";
import { FakeAudit } from "../../src/adapters/fakes/services.js";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { validateAuditAppend } from "../../src/domain/audit-chain.js";
import { ForbiddenError } from "../../src/errors/index.js";
import { createLogger } from "../../src/observability/log.js";
import type { AuditAppend } from "../../src/ports/services.js";
import type { ResolvedTenant } from "../../src/ports/tenant-resolver.js";
import { RetentionService, type PersonalDataCounts, type PurgeCounts } from "../../src/persistence/retention.js";
import { parseTenantConfig } from "../../src/tenancy/config.js";
import { issueTenantContext, type TenantContext } from "../../src/tenancy/context.js";
import { demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";

const correlationId = "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e";
function tenant(raw: Record<string, unknown>): ResolvedTenant {
  const config = parseTenantConfig(raw);
  return { config, context: issueTenantContext({ tenantId: config.tenant_id, tenantRef: config.tenant_ref, region: config.region, correlationId }) };
}
const tenantA = tenant(demoTenantConfig());
const tenantB = tenant(demoTenantConfigB());
const counts: PurgeCounts = { transcripts: 3, reports: 1, tickets: 1, ticketAttempts: 2, notices: 0, calls: 1, idempotencyKeys: 2 };

class FakeRetentionStore {
  readonly purged: string[] = [];
  readonly deleted: string[] = [];
  constructor(private readonly failFor?: string) {}
  purgeExpired(context: TenantContext): Promise<PurgeCounts> {
    if (context.tenantId === this.failFor) return Promise.reject(new Error("synthetic failure"));
    this.purged.push(context.tenantId);
    return Promise.resolve(counts);
  }
  deletePersonalData(context: TenantContext, token: string): Promise<PersonalDataCounts> {
    this.deleted.push(`${context.tenantId}:${token}`);
    return Promise.resolve({ personalValues: 1, employees: 1, transcripts: 0 });
  }
}

class RecordingAudit extends FakeAudit {
  readonly appended: AuditAppend[] = [];
  override append(context: TenantContext, event: AuditAppend) {
    this.appended.push(event);
    return super.append(context, event);
  }
}

function build(store: FakeRetentionStore, audit = new RecordingAudit()) {
  const lines: string[] = [];
  const service = new RetentionService({
    store,
    audit,
    ids: new SequentialIds(),
    logger: createLogger({ level: "info", clock: new FakeClock(), sink: (line) => lines.push(line) }),
    tenants: () => Promise.resolve([tenantA, tenantB]),
  });
  return { service, audit, lines };
}

describe("RetentionService", () => {
  it("continues with the next tenant when one tenant's purge fails, and audits each successful run", async () => {
    const store = new FakeRetentionStore(tenantA.context.tenantId);
    const { service, audit, lines } = build(store);
    const result = await service.runOnce();
    expect(result).toEqual({ tenants: 1, failed: 1, deleted: 10 });
    expect(store.purged).toEqual([tenantB.context.tenantId]);
    expect(audit.appended).toHaveLength(1);
    const event = audit.appended[0];
    expect(event?.eventType).toBe("retention_run");
    expect(() => validateAuditAppend(event)).not.toThrow();
    expect(lines.join("\n")).toContain("retention.purge_failed");
  });

  it("writes a contract-valid personal_data_deleted event with the admin as actor", async () => {
    const store = new FakeRetentionStore();
    const { service, audit } = build(store);
    const admin = { tenantId: tenantA.context.tenantId, roles: ["tenant_admin"], subjectRef: "tok_ADMINSYNTHETIC0001" };
    await service.deletePersonalData(admin, tenantA.context, "tok_WORKERDELETEME0001");
    const event = audit.appended[0];
    expect(event).toMatchObject({ eventType: "personal_data_deleted", actor: "tok_ADMINSYNTHETIC0001", payload: { subject_token: "tok_WORKERDELETEME0001" } });
    expect(() => validateAuditAppend(event)).not.toThrow();
  });

  it("deletes nothing and audits nothing when the subject is not allowed", async () => {
    const store = new FakeRetentionStore();
    const { service, audit } = build(store);
    const responder = { tenantId: tenantA.context.tenantId, roles: ["on_call_responder", "field_worker"], subjectRef: "tok_ADMINSYNTHETIC0001" };
    await expect(service.deletePersonalData(responder, tenantA.context, "tok_WORKERDELETEME0001")).rejects.toBeInstanceOf(ForbiddenError);
    expect(store.deleted).toEqual([]);
    expect(audit.appended).toEqual([]);
  });
});
