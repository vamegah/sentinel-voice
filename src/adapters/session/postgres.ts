// Shared session store on PostgreSQL (R-20; decision 0016; migration 0009). Same contract as the in-memory
// store (src/ports/session-store.ts): tenant-scoped keys, TTL expiry using the injected clock, and
// compare-and-set writes. Every statement runs through TenantDatabase.withTenant, so row-level security
// limits it to the caller's tenant. The service role has no DELETE grant: removing an entry sets its
// expires_at to now, and purge_session_state deletes expired rows later.
// Fits a transaction-mode connection pooler (INT-43): only transaction-local settings and
// pg_advisory_xact_lock are used.
import type { ClockPort } from "../../ports/clock.js";
import type { CallSession, PutResult, SessionStorePort, StoredSession } from "../../ports/session-store.js";
import type { TenantDatabase } from "../../persistence/db.js";
import type { TenantContext } from "../../tenancy/context.js";

const callSidPattern = /^[A-Za-z0-9_-]{1,64}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

function assertSeconds(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 86_400) throw new RangeError(`${name} must be whole seconds from 1 to 86400`);
}
function assertCallSid(callSid: string): void {
  if (!callSidPattern.test(callSid)) throw new RangeError("invalid call SID");
}
function assertKey(what: string, key: string): void {
  if (!keyPattern.test(key)) throw new RangeError(`invalid ${what}`);
}

export class PostgresSessionStore implements SessionStorePort {
  constructor(
    private readonly database: TenantDatabase,
    private readonly clock: ClockPort,
  ) {}

  private now(): Date {
    return this.clock.now();
  }
  private later(seconds: number): Date {
    return new Date(this.now().getTime() + seconds * 1000);
  }

  async getCall(context: TenantContext, callSid: string): Promise<StoredSession | undefined> {
    assertCallSid(callSid);
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ body: CallSession; version: number }>(
        "SELECT body, version FROM session_calls WHERE tenant_id = $1 AND call_sid = $2 AND expires_at > $3",
        [context.tenantId, callSid, this.now()],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : { session: row.body, version: row.version };
    });
  }

  async putCall(context: TenantContext, callSid: string, session: CallSession, expectedVersion: number, ttlSeconds: number): Promise<PutResult> {
    assertSeconds("ttlSeconds", ttlSeconds);
    assertCallSid(callSid);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) return { ok: false, reason: "version_conflict" };
    const body = JSON.stringify(session);
    return await this.database.withTenant(context, async (client) => {
      const now = this.now();
      const expires = this.later(ttlSeconds);
      // A new call (expected 0) may also replace an expired row, which counts as absent.
      const result =
        expectedVersion === 0
          ? await client.query<{ version: number }>(
              `INSERT INTO session_calls (tenant_id, call_sid, version, body, expires_at) VALUES ($1, $2, 1, $3::jsonb, $4)
               ON CONFLICT (tenant_id, call_sid) DO UPDATE SET version = 1, body = EXCLUDED.body, expires_at = EXCLUDED.expires_at
               WHERE session_calls.expires_at <= $5
               RETURNING version`,
              [context.tenantId, callSid, body, expires, now],
            )
          : await client.query<{ version: number }>(
              `UPDATE session_calls SET version = version + 1, body = $3::jsonb, expires_at = $4
               WHERE tenant_id = $1 AND call_sid = $2 AND version = $5 AND expires_at > $6
               RETURNING version`,
              [context.tenantId, callSid, body, expires, expectedVersion, now],
            );
      const row = result.rows[0];
      return row === undefined ? { ok: false, reason: "version_conflict" } : { ok: true, version: row.version };
    });
  }

  async markEventProcessed(context: TenantContext, callSid: string, eventId: string, ttlSeconds: number): Promise<boolean> {
    assertSeconds("ttlSeconds", ttlSeconds);
    assertCallSid(callSid);
    assertKey("event id", eventId);
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query(
        `INSERT INTO session_events (tenant_id, call_sid, event_id, expires_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, call_sid, event_id) DO UPDATE SET expires_at = EXCLUDED.expires_at
         WHERE session_events.expires_at <= $5
         RETURNING 1`,
        [context.tenantId, callSid, eventId, this.later(ttlSeconds), this.now()],
      );
      return result.rows.length === 1;
    });
  }

  async clearEventProcessed(context: TenantContext, callSid: string, eventId: string): Promise<void> {
    assertCallSid(callSid);
    assertKey("event id", eventId);
    await this.database.withTenant(context, async (client) => {
      await client.query("UPDATE session_events SET expires_at = $4 WHERE tenant_id = $1 AND call_sid = $2 AND event_id = $3 AND expires_at > $4", [
        context.tenantId,
        callSid,
        eventId,
        this.now(),
      ]);
    });
  }

  async incrementCounter(context: TenantContext, key: string, windowSeconds: number): Promise<number> {
    assertSeconds("windowSeconds", windowSeconds);
    assertKey("counter key", key);
    const now = this.now();
    const windowStart = Math.floor(now.getTime() / 1000 / windowSeconds);
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ count: number }>(
        `INSERT INTO session_counters (tenant_id, counter_key, window_seconds, window_start, count, expires_at) VALUES ($1, $2, $3, $4, 1, $5)
         ON CONFLICT (tenant_id, counter_key, window_seconds, window_start) DO UPDATE SET
           count = CASE WHEN session_counters.expires_at <= $6 THEN 1 ELSE session_counters.count + 1 END,
           expires_at = EXCLUDED.expires_at
         RETURNING count`,
        [context.tenantId, key, windowSeconds, windowStart, this.later(windowSeconds), now],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("counter upsert returned no row");
      return row.count;
    });
  }

  async acquireSlot(context: TenantContext, key: string, holder: string, limit: number, ttlSeconds: number): Promise<boolean> {
    assertSeconds("ttlSeconds", ttlSeconds);
    assertKey("slot key or holder", key);
    assertKey("slot key or holder", holder);
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive whole number");
    return await this.database.withTenant(context, async (client) => {
      // Serializes takers of this tenant's slot key, so two instances cannot both take the last slot.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`session-slots|${context.tenantId}|${key}`]);
      const now = this.now();
      const live = await client.query<{ holder: string }>("SELECT holder FROM session_slots WHERE tenant_id = $1 AND slot_key = $2 AND expires_at > $3", [
        context.tenantId,
        key,
        now,
      ]);
      const holders = live.rows.map((row) => row.holder);
      if (!holders.includes(holder) && holders.length >= limit) return false;
      await client.query(
        `INSERT INTO session_slots (tenant_id, slot_key, holder, expires_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, slot_key, holder) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [context.tenantId, key, holder, this.later(ttlSeconds)],
      );
      return true;
    });
  }

  async releaseSlot(context: TenantContext, key: string, holder: string): Promise<void> {
    assertKey("slot key or holder", key);
    assertKey("slot key or holder", holder);
    await this.database.withTenant(context, async (client) => {
      await client.query("UPDATE session_slots SET expires_at = $4 WHERE tenant_id = $1 AND slot_key = $2 AND holder = $3 AND expires_at > $4", [
        context.tenantId,
        key,
        holder,
        this.now(),
      ]);
    });
  }

  async setFlag(context: TenantContext, key: string, ttlSeconds: number): Promise<void> {
    assertSeconds("ttlSeconds", ttlSeconds);
    assertKey("flag key", key);
    await this.database.withTenant(context, async (client) => {
      await client.query(
        `INSERT INTO session_flags (tenant_id, flag_key, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, flag_key) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [context.tenantId, key, this.later(ttlSeconds)],
      );
    });
  }

  async hasFlag(context: TenantContext, key: string): Promise<boolean> {
    assertKey("flag key", key);
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query("SELECT 1 FROM session_flags WHERE tenant_id = $1 AND flag_key = $2 AND expires_at > $3", [context.tenantId, key, this.now()]);
      return result.rows.length === 1;
    });
  }

  /** Deletes the tenant's expired session rows (purge_session_state, database clock). Returns the count. */
  async purgeExpired(context: TenantContext): Promise<number> {
    return await this.database.withTenant(context, async (client) => {
      const result = await client.query<{ purge_session_state: number }>("SELECT purge_session_state($1)", [context.tenantId]);
      return result.rows[0]?.purge_session_state ?? 0;
    });
  }
}
