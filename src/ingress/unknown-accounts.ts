// Unknown Account SIDs on SentinelVoice's own Twilio routes (threat-model F-08, owner approved 2026-12-31).
// An Account SID that matched no tenant is answered 403 without a database lookup for UNKNOWN_ACCOUNT_TTL_SECONDS,
// the same time the TAC SDK keeps unknown accounts on its routes (INT-30). A tenant added meanwhile is accepted
// once the entry expires. At most UNKNOWN_ACCOUNT_MAX_ENTRIES are kept; the oldest is dropped when full.
import type { ClockPort } from "../ports/clock.js";

export const UNKNOWN_ACCOUNT_TTL_SECONDS = 60;
export const UNKNOWN_ACCOUNT_MAX_ENTRIES = 10_000;

export class UnknownAccountCache {
  private readonly expiresAt = new Map<string, number>();

  constructor(
    private readonly clock: ClockPort,
    private readonly ttlSeconds: number = UNKNOWN_ACCOUNT_TTL_SECONDS,
    private readonly maxEntries: number = UNKNOWN_ACCOUNT_MAX_ENTRIES,
  ) {}

  has(accountSid: string): boolean {
    const until = this.expiresAt.get(accountSid);
    if (until === undefined) return false;
    if (until > this.clock.now().getTime()) return true;
    this.expiresAt.delete(accountSid);
    return false;
  }

  remember(accountSid: string): void {
    this.expiresAt.delete(accountSid);
    this.expiresAt.set(accountSid, this.clock.now().getTime() + this.ttlSeconds * 1000);
    while (this.expiresAt.size > this.maxEntries) {
      const oldest = this.expiresAt.keys().next();
      if (oldest.done === true) break;
      this.expiresAt.delete(oldest.value);
    }
  }

  get size(): number {
    return this.expiresAt.size;
  }
}
