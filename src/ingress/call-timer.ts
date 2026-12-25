// Per-call time cap (T-032; D-14: 5 minutes per call on the demo number). Conversation Relay has no
// maximum-duration attribute (INT-31), so the service ends the call itself. The deadline is computed from
// the call's start time in the shared session (D-16), so a reconnect that lands on another instance keeps
// the original deadline instead of starting a new one. Timers are instance-local; they only trigger the end.

/** Schedules work after a delay and returns a cancel function. Injected so tests control time. */
export type Scheduler = (delayMs: number, task: () => void) => () => void;

export const systemScheduler: Scheduler = (delayMs, task) => {
  const handle = setTimeout(task, delayMs);
  handle.unref();
  return () => {
    clearTimeout(handle);
  };
};

export class CallTimers {
  private readonly cancels = new Map<string, () => void>();

  constructor(private readonly scheduler: Scheduler) {}

  /**
   * Starts the cap for a call unless one is already running on this instance. delayMs may be 0 or less when
   * the call is already over its cap (for example after a late reconnect); the task then runs at once.
   */
  start(callRef: string, delayMs: number, task: () => void): void {
    if (this.cancels.has(callRef)) return;
    const cancel = this.scheduler(Math.max(0, delayMs), () => {
      this.cancels.delete(callRef);
      task();
    });
    this.cancels.set(callRef, cancel);
  }

  cancel(callRef: string): void {
    this.cancels.get(callRef)?.();
    this.cancels.delete(callRef);
  }

  has(callRef: string): boolean {
    return this.cancels.has(callRef);
  }

  get size(): number {
    return this.cancels.size;
  }
}

/** Milliseconds left before the cap, from the stored call start. */
export function remainingMs(startedAtIso: string, now: Date, maxCallSeconds: number): number {
  const started = Date.parse(startedAtIso);
  if (Number.isNaN(started)) return 0;
  return started + maxCallSeconds * 1000 - now.getTime();
}
