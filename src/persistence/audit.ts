// PostgreSQL audit store (T-022). Appends contract-exact, hash-chained records to audit_log (insert-only
// for the service role, migration 0001) and verifies a tenant's chain.
// - A transaction-scoped advisory lock per tenant serializes appends, so seq and prev_hash never fork.
// - The same (call, event type, event key) is stored once; a repeat returns the existing record.
// - Payloads are validated first: tokens, codes, numbers and booleans only, no free text (D-05).
import {
  buildAuditRecord,
  validateAuditAppend,
  verifyChain,
  verifyChainAgainstSeals,
  type AnchoredVerification,
  type AuditEventType,
  type AuditPayloadValue,
  type AuditRecord,
  type ChainVerification,
  type SealAnchor,
} from "../domain/audit-chain.js";
import type { ClockPort } from "../ports/clock.js";
import type { AuditAppend, AuditPort, AuditRecordRef, AuditVerifyResult } from "../ports/services.js";
import type { TenantContext } from "../tenancy/context.js";
import type { TenantClient, TenantDatabase } from "./db.js";

const noCall = "00000000-0000-0000-0000-000000000000";

export interface AuditRow {
  seq: string;
  tenant_id: string;
  call_id: string | null;
  correlation_id: string;
  event_type: AuditEventType;
  event_key: string;
  actor: string;
  payload: Record<string, AuditPayloadValue>;
  created_at: Date;
  prev_hash: string;
  hash: string;
}

export function auditRecordFromRow(row: AuditRow): AuditRecord {
  return {
    schema_version: "1.0.0",
    seq: Number(row.seq),
    tenant_id: row.tenant_id,
    ...(row.call_id === null ? {} : { call_id: row.call_id }),
    correlation_id: row.correlation_id,
    event_type: row.event_type,
    event_key: row.event_key,
    actor: row.actor,
    payload: row.payload,
    created_at: row.created_at.toISOString(),
    prev_hash: row.prev_hash,
    hash: row.hash,
  };
}

export const auditColumns = "seq, tenant_id, call_id, correlation_id, event_type, event_key, actor, payload, created_at, prev_hash, hash";

export class PostgresAuditStore implements AuditPort {
  constructor(
    private readonly database: TenantDatabase,
    private readonly clock: ClockPort,
  ) {}

  async append(context: TenantContext, raw: AuditAppend): Promise<AuditRecordRef> {
    const event = validateAuditAppend(raw);
    return await this.database.withTenant(context, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`audit|${context.tenantId}`]);
      const existing = await client.query<{ seq: string; hash: string }>(
        "SELECT seq, hash FROM audit_log WHERE tenant_id = $1 AND COALESCE(call_id, $2::uuid) = $3::uuid AND event_type = $4 AND event_key = $5",
        [context.tenantId, noCall, event.callId ?? noCall, event.eventType, event.eventKey],
      );
      const found = existing.rows[0];
      if (found !== undefined) return { seq: Number(found.seq), hash: found.hash };
      const last = await client.query<{ seq: string; hash: string }>("SELECT seq, hash FROM audit_log WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1", [
        context.tenantId,
      ]);
      const previous = last.rows[0] === undefined ? undefined : { seq: Number(last.rows[0].seq), hash: last.rows[0].hash };
      // Millisecond precision so the stored timestamp reads back to the same ISO string that was hashed.
      const createdAt = new Date(Math.floor(this.clock.now().getTime()));
      const record = buildAuditRecord({ previous, tenantId: context.tenantId, correlationId: context.correlationId, createdAt, event });
      await client.query(
        `INSERT INTO audit_log (${auditColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          record.seq,
          record.tenant_id,
          record.call_id ?? null,
          record.correlation_id,
          record.event_type,
          record.event_key,
          record.actor,
          JSON.stringify(record.payload),
          createdAt,
          record.prev_hash,
          record.hash,
        ],
      );
      return { seq: record.seq, hash: record.hash };
    });
  }

  async verify(context: TenantContext): Promise<AuditVerifyResult> {
    const result = await this.verifyDetailed(context);
    return result.valid ? { valid: true, records: result.records } : { valid: false, brokenAtSeq: result.brokenAtSeq };
  }

  /** Verification with the reason for a break. */
  async verifyDetailed(context: TenantContext): Promise<ChainVerification> {
    return await this.database.withTenant(context, async (client) => verifyChain(context.tenantId, await this.readChain(client, context.tenantId)));
  }

  /** Verification that also checks the chain against the sealed segments' anchors (threat-model F-06). */
  async verifyAnchored(context: TenantContext, seals: readonly SealAnchor[]): Promise<AnchoredVerification> {
    return await this.database.withTenant(context, async (client) => verifyChainAgainstSeals(context.tenantId, await this.readChain(client, context.tenantId), seals));
  }

  /** Records from fromSeq on, in order, at most limit of them (sealed export, T-045). */
  async readRecords(context: TenantContext, fromSeq: number, limit: number): Promise<AuditRecord[]> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<AuditRow>(`SELECT ${auditColumns} FROM audit_log WHERE tenant_id = $1 AND seq >= $2 ORDER BY seq LIMIT $3`, [
        context.tenantId,
        fromSeq,
        limit,
      ]);
      return result.rows.map(auditRecordFromRow);
    });
  }

  private async readChain(client: TenantClient, tenantId: string): Promise<AuditRecord[]> {
    const result = await client.query<AuditRow>(`SELECT ${auditColumns} FROM audit_log WHERE tenant_id = $1 ORDER BY seq`, [tenantId]);
    return result.rows.map(auditRecordFromRow);
  }
}
