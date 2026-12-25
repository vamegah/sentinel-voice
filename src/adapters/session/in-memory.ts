// In-memory session store (T-019a) for tests and local runs. It behaves like a shared key-value store:
// values are stored as JSON strings (no shared object references), keys are tenant-scoped, entries expire
// by TTL using the injected clock, and writes use compare-and-set. Several store instances built on one
// SessionBacking act like several function instances sharing one Redis-compatible database.
// The Redis-compatible adapter waits for the provider choice (OQ-34).
import type { ClockPort } from "../../ports/clock.js";
import type { CallSession, PutResult, SessionStorePort, StoredSession } from "../../ports/session-store.js";
import type { TenantContext } from "../../tenancy/context.js";

interface Entry {
  readonly value: string;
  readonly expiresAtMs: number;
}

/** The shared "database" behind one or more store instances. */
export class SessionBacking {
  readonly entries = new Map<string, Entry>();
}

const callSidPattern = /^[A-Za-z0-9_-]{1,64}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

function assertSeconds(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 86_400) throw new RangeError(`${name} must be whole seconds from 1 to 86400`);
}

export class InMemorySessionStore implements SessionStorePort {
  constructor(
    private readonly backing: SessionBacking,
    private readonly clock: ClockPort,
  ) {}

  async getCall(context: TenantContext, callSid: string): Promise<StoredSession | undefined> {
    const raw = this.read(this.callKey(context, callSid));
    return raw === undefined ? undefined : (JSON.parse(raw) as StoredSession);
  }

  async putCall(context: TenantContext, callSid: string, session: CallSession, expectedVersion: number, ttlSeconds: number): Promise<PutResult> {
    assertSeconds("ttlSeconds", ttlSeconds);
    const key = this.callKey(context, callSid);
    const current = this.read(key);
    const currentVersion = current === undefined ? 0 : (JSON.parse(current) as StoredSession).version;
    if (currentVersion !== expectedVersion) return { ok: false, reason: "version_conflict" };
    const version = currentVersion + 1;
    this.write(key, JSON.stringify({ session, version } satisfies StoredSession), ttlSeconds);
    return { ok: true, version };
  }

  async markEventProcessed(context: TenantContext, callSid: string, eventId: string, ttlSeconds: number): Promise<boolean> {
    assertSeconds("ttlSeconds", ttlSeconds);
    if (!keyPattern.test(eventId)) throw new RangeError("invalid event id");
    const key = `${this.callKey(context, callSid)}:event:${eventId}`;
    if (this.read(key) !== undefined) return false;
    this.write(key, "1", ttlSeconds);
    return true;
  }
  async clearEventProcessed(context: TenantContext, callSid: string, eventId: string): Promise<void> {
    if (!keyPattern.test(eventId)) throw new RangeError("invalid event id");
    this.backing.entries.delete(`${this.callKey(context, callSid)}:event:${eventId}`);
  }

  async incrementCounter(context: TenantContext, key: string, windowSeconds: number): Promise<number> {
    assertSeconds("windowSeconds", windowSeconds);
    if (!keyPattern.test(key)) throw new RangeError("invalid counter key");
    const windowStart = Math.floor(this.clock.now().getTime() / 1000 / windowSeconds);
    const fullKey = `tenant:${context.tenantId}:counter:${key}:${String(windowSeconds)}:${String(windowStart)}`;
    const count = Number(this.read(fullKey) ?? "0") + 1;
    this.write(fullKey, String(count), windowSeconds);
    return count;
  }

  async acquireSlot(context: TenantContext, key: string, holder: string, limit: number, ttlSeconds: number): Promise<boolean> {
    assertSeconds("ttlSeconds", ttlSeconds);
    if (!keyPattern.test(key) || !keyPattern.test(holder)) throw new RangeError("invalid slot key or holder");
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive whole number");
    const fullKey = `tenant:${context.tenantId}:slots:${key}`;
    const now = this.clock.now().getTime();
    const holders = this.liveHolders(fullKey, now);
    if (holders[holder] === undefined && Object.keys(holders).length >= limit) return false;
    holders[holder] = now + ttlSeconds * 1000;
    this.backing.entries.set(fullKey, { value: JSON.stringify(holders), expiresAtMs: Math.max(...Object.values(holders)) });
    return true;
  }
  async releaseSlot(context: TenantContext, key: string, holder: string): Promise<void> {
    if (!keyPattern.test(key) || !keyPattern.test(holder)) throw new RangeError("invalid slot key or holder");
    const fullKey = `tenant:${context.tenantId}:slots:${key}`;
    const holders = Object.fromEntries(Object.entries(this.liveHolders(fullKey, this.clock.now().getTime())).filter(([name]) => name !== holder));
    const expiries = Object.values(holders);
    if (expiries.length === 0) this.backing.entries.delete(fullKey);
    else this.backing.entries.set(fullKey, { value: JSON.stringify(holders), expiresAtMs: Math.max(...expiries) });
  }
  private liveHolders(fullKey: string, now: number): Record<string, number> {
    const raw = this.read(fullKey);
    const parsed = raw === undefined ? {} : (JSON.parse(raw) as Record<string, number>);
    return Object.fromEntries(Object.entries(parsed).filter(([, expires]) => expires > now));
  }
  async setFlag(context: TenantContext, key: string, ttlSeconds: number): Promise<void> {
    assertSeconds("ttlSeconds", ttlSeconds);
    if (!keyPattern.test(key)) throw new RangeError("invalid flag key");
    this.write(`tenant:${context.tenantId}:flag:${key}`, "1", ttlSeconds);
  }

  async hasFlag(context: TenantContext, key: string): Promise<boolean> {
    if (!keyPattern.test(key)) throw new RangeError("invalid flag key");
    return this.read(`tenant:${context.tenantId}:flag:${key}`) !== undefined;
  }

  private callKey(context: TenantContext, callSid: string): string {
    if (!callSidPattern.test(callSid)) throw new RangeError("invalid call SID");
    return `tenant:${context.tenantId}:call:${callSid}`;
  }

  private read(key: string): string | undefined {
    const entry = this.backing.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAtMs <= this.clock.now().getTime()) {
      this.backing.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  private write(key: string, value: string, ttlSeconds: number): void {
    this.backing.entries.set(key, { value, expiresAtMs: this.clock.now().getTime() + ttlSeconds * 1000 });
  }
}
