// Keypad pause timeout (T-035). Conversation Relay sends one dtmf message per key and has no keypad
// timeout of its own for our entries, so a caller who types three digits and stops would wait forever.
// After each digit this restarts a short timer; when it fires, the ingress sends a "#" for the call, which
// submits whatever was typed (src/orchestrator/keypad.ts). A "#" with nothing typed does nothing, so a
// stray timer is harmless. Timers are instance-local; the typed keys themselves live in the shared session.
import type { Scheduler } from "./call-timer.js";

/** Pause after a keypress before a partial entry is submitted. */
export const KEYPAD_PAUSE_MS = 5000;

export class KeypadPauseTimers {
  private readonly cancels = new Map<string, () => void>();

  constructor(
    private readonly scheduler: Scheduler,
    private readonly pauseMs: number = KEYPAD_PAUSE_MS,
  ) {}

  /** Handles a key: digits restart the call's timer, # and * stop it. */
  keyPressed(callRef: string, key: string, onPause: () => void): void {
    this.cancel(callRef);
    if (!/^[0-9]$/.test(key)) return;
    const cancel = this.scheduler(this.pauseMs, () => {
      this.cancels.delete(callRef);
      onPause();
    });
    this.cancels.set(callRef, cancel);
  }

  /** Stops the call's timer, for example when the caller speaks or the socket closes. */
  cancel(callRef: string): void {
    this.cancels.get(callRef)?.();
    this.cancels.delete(callRef);
  }

  get size(): number {
    return this.cancels.size;
  }
}
