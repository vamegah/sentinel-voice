// Per-address failure limit on the public Twilio routes (threat-model F-08, owner approved 2026-12-31).
// Only refused requests (400 or 403) count, so Twilio's real, signed requests are never limited. An address with
// IP_FAILURES_PER_MINUTE refusals in the current clock minute gets 429 before any body parsing, tenant lookup or
// signature check until the minute ends. State is in this process only (one instance on Lightsail, decision 0023)
// and holds at most IP_GUARD_MAX_ENTRIES addresses; the oldest is dropped when full. Addresses are never logged.
import type { ClockPort } from "../ports/clock.js";

export const IP_FAILURES_PER_MINUTE = 20;
export const IP_GUARD_MAX_ENTRIES = 10_000;
const WINDOW_MS = 60_000;

interface Entry {
  window: number;
  failures: number;
}

export class IpFailureGuard {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly clock: ClockPort,
    private readonly limit: number = IP_FAILURES_PER_MINUTE,
    private readonly maxEntries: number = IP_GUARD_MAX_ENTRIES,
  ) {
    for (const [name, value] of Object.entries({ limit, maxEntries })) {
      if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive whole number`);
    }
  }

  /** True when the address has reached the limit in the current minute. */
  isLimited(address: string): boolean {
    const entry = this.entries.get(address);
    return entry !== undefined && entry.window === this.window() && entry.failures >= this.limit;
  }

  /** Counts one refused request from the address. */
  recordFailure(address: string): void {
    const window = this.window();
    const entry = this.entries.get(address);
    if (entry !== undefined && entry.window === window) {
      entry.failures += 1;
      return;
    }
    // New or expired: re-insert so the map's insertion order stays oldest first.
    this.entries.delete(address);
    this.entries.set(address, { window, failures: 1 });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Number of addresses tracked (for tests of the memory bound). */
  get size(): number {
    return this.entries.size;
  }

  private window(): number {
    return Math.floor(this.clock.now().getTime() / WINDOW_MS);
  }
}
