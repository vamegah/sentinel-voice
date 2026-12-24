import type { ClockPort } from "../../ports/clock.js";

/** Deterministic clock for tests: starts at a fixed instant and moves only when told to. */
export class FakeClock implements ClockPort {
  private current: number;

  constructor(start: Date | string = "2027-01-02T10:00:00.000Z") {
    this.current = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(milliseconds: number): void {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError("FakeClock can only move forward");
    }
    this.current += milliseconds;
  }
}
