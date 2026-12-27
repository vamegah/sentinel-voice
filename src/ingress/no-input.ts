// No-input timer (audit finding A-D1, R-07; requirements 4.1; decision 0015). Conversation Relay sends no
// message when the caller stays silent and none when text-to-speech playback ends (websocket-messages page,
// read 2026-12-27; INT-41), so the service measures silence itself:
// - Each time the agent speaks, the call's estimated end of speech moves forward by an estimate of how long
//   the text takes to say. The timer fires NO_INPUT_MS after that estimated end.
// - Caller input stops the timer: a final prompt, a keypress, an interrupt, and partial prompts (last=false,
//   sent because the TwiML sets partialPrompts), so a caller who talks for a long time is not cut off.
// - When it fires, the ingress gives the orchestrator a "silence" event (consent re-prompt, "are you still
//   there?", or ending an abandoned call, per fsm.ts).
// The speech-length estimate is an approximation, not a measured value: Twilio documents no playback-finished
// signal. Timers are instance-local, like the keypad pause and the call cap.
import type { Scheduler } from "./call-timer.js";

/** Silence after the agent's estimated end of speech before a "silence" event is raised. */
export const NO_INPUT_MS = 8000;

/** Estimated speaking time per word (about 150 words per minute). An assumption, not a measured TTS rate. */
export const ESTIMATED_MS_PER_WORD = 400;

/** Estimated time to say the text aloud. */
export function estimateSpeechMs(text: string): number {
  const words = text.trim() === "" ? 0 : text.trim().split(/\s+/).length;
  return words * ESTIMATED_MS_PER_WORD;
}

interface Pending {
  readonly cancel: () => void;
  /** Epoch ms at which the agent is estimated to finish speaking. */
  readonly speakingUntil: number;
}

export class NoInputTimers {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly scheduler: Scheduler,
    private readonly noInputMs: number = NO_INPUT_MS,
  ) {}

  /**
   * The agent spoke (or queued) text on the call at nowMs. Restarts the call's timer so it fires noInputMs
   * after the estimated end of everything said so far. Text said while earlier text is still estimated to be
   * playing is added to the end of it.
   */
  spoke(callRef: string, text: string, nowMs: number, onSilence: () => void): void {
    const previous = this.pending.get(callRef);
    previous?.cancel();
    const start = Math.max(nowMs, previous?.speakingUntil ?? 0);
    const speakingUntil = start + estimateSpeechMs(text);
    const cancel = this.scheduler(speakingUntil + this.noInputMs - nowMs, () => {
      this.pending.delete(callRef);
      onSilence();
    });
    this.pending.set(callRef, { cancel, speakingUntil });
  }

  /** Caller input arrived, or the call is ending: stops the call's timer. */
  cancel(callRef: string): void {
    this.pending.get(callRef)?.cancel();
    this.pending.delete(callRef);
  }

  has(callRef: string): boolean {
    return this.pending.has(callRef);
  }

  get size(): number {
    return this.pending.size;
  }
}
