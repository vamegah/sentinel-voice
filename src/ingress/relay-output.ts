// Telephony output on Conversation Relay (T-031). Implements the orchestrator's TelephonyOutputPort for the
// calls whose WebSocket this instance holds (the TAC SDK pins a call to the process holding its socket).
//
// Two facts of the TAC SDK 2.8.0 voice channel in Conversation Relay-only mode shape this class:
// - The call's socket is registered for sending only when the first prompt or keypress arrives, not at
//   setup. So the consent prompt is spoken by Conversation Relay itself as the TwiML welcomeGreeting, and
//   the orchestrator's first "say" of that same text is not sent again. Any other text produced before the
//   socket is registered is queued and sent when it is.
// - Speech and keypad input are both active for the whole call (dtmfDetection), so set_input_mode needs
//   no message; keypad-first prompting is T-035.
import { ExternalFailureError } from "../errors/index.js";
import type { OutboundAction, TelephonyOutputPort } from "../ports/telephony.js";

/** How a live call is reached. Implemented on the TAC voice channel in tac-ingress.ts; faked in tests. */
export interface RelaySink {
  /** Speaks text on the call (a Conversation Relay text message). */
  sendText(text: string): Promise<void>;
  /** Ends the Conversation Relay session (an end message), with IDs-only handoff data when given. */
  sendEnd(handoffData: string | undefined): Promise<void>;
}

/** Told about each say and end the orchestrator asks for, whether sent, skipped or queued (no-input timer). */
export type OutputObserver = (action: OutboundAction) => void;

interface LiveCall {
  readonly sink: RelaySink;
  readonly welcomeGreeting: string;
  readonly onOutput: OutputObserver | undefined;
  greetingPending: boolean;
  connected: boolean;
  readonly queued: string[];
}

export class LiveCallRegistry implements TelephonyOutputPort {
  private readonly calls = new Map<string, LiveCall>();

  /** Starts tracking a call at Conversation Relay setup. welcomeGreeting is the text the TwiML greeting speaks. */
  open(callRef: string, sink: RelaySink, options: { welcomeGreeting: string; onOutput?: OutputObserver }): void {
    if (this.calls.has(callRef)) return; // A reconnect setup keeps the existing entry.
    this.calls.set(callRef, { sink, welcomeGreeting: options.welcomeGreeting, onOutput: options.onOutput, greetingPending: true, connected: false, queued: [] });
  }

  /** The call's socket can now carry messages: sends any queued text in order. */
  async markConnected(callRef: string): Promise<void> {
    const call = this.calls.get(callRef);
    if (call === undefined || call.connected) return;
    call.connected = true;
    while (call.queued.length > 0) {
      const text = call.queued.shift();
      if (text !== undefined) await call.sink.sendText(text);
    }
  }

  close(callRef: string): void {
    this.calls.delete(callRef);
  }

  has(callRef: string): boolean {
    return this.calls.has(callRef);
  }

  get size(): number {
    return this.calls.size;
  }

  async send(callRef: string, action: OutboundAction): Promise<void> {
    const call = this.calls.get(callRef);
    if (call === undefined) throw new ExternalFailureError("telephony");
    call.onOutput?.(action);
    switch (action.kind) {
      case "say": {
        if (call.greetingPending) {
          call.greetingPending = false;
          if (action.text === call.welcomeGreeting) return;
        }
        if (!call.connected) {
          call.queued.push(action.text);
          return;
        }
        await call.sink.sendText(action.text);
        return;
      }
      case "set_input_mode":
        return;
      case "end":
        await call.sink.sendEnd(action.handoffData);
        return;
    }
  }
}
