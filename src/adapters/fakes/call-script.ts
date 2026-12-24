// Scripted inbound call events for tests (T-019). Builds a sequence of normalized events and lets tests
// inject transport faults: duplicates, reordering and drops, which Twilio retries and WebSocket
// reconnects can cause (INT-12; design Error Handling "Duplicate events").
import type { InboundCallEvent } from "../../ports/telephony.js";

type EventBody = InboundCallEvent extends infer E ? (E extends InboundCallEvent ? Omit<E, "eventId"> : never) : never;

export class CallScript {
  private readonly events: InboundCallEvent[] = [];

  constructor(private readonly callRef = "tok_CALL0000000000000001") {}

  add(event: EventBody): this {
    this.events.push({ ...event, eventId: `${this.callRef}-evt-${String(this.events.length + 1).padStart(3, "0")}` } as InboundCallEvent);
    return this;
  }

  connected(admitted = true): this {
    return this.add({ kind: "connected", admitted });
  }

  speech(text: string, confidence = 0.95): this {
    return this.add({ kind: "speech", text, confidence });
  }

  dtmf(digits: string): this {
    return this.add({ kind: "dtmf", digits });
  }

  silence(): this {
    return this.add({ kind: "silence" });
  }

  ended(): this {
    return this.add({ kind: "ended" });
  }

  /** The events as scripted. */
  build(): readonly InboundCallEvent[] {
    return [...this.events];
  }

  /** The events with the event at `index` delivered twice in a row (same eventId). */
  withDuplicate(index: number): readonly InboundCallEvent[] {
    const event = this.events[index];
    if (event === undefined) throw new RangeError("no event at index");
    return [...this.events.slice(0, index + 1), event, ...this.events.slice(index + 1)];
  }

  /** The events with the events at `index` and `index + 1` swapped. */
  withSwap(index: number): readonly InboundCallEvent[] {
    const copy = [...this.events];
    const first = copy[index];
    const second = copy[index + 1];
    if (first === undefined || second === undefined) throw new RangeError("no events to swap");
    copy[index] = second;
    copy[index + 1] = first;
    return copy;
  }

  /** The events with the event at `index` removed. */
  withDrop(index: number): readonly InboundCallEvent[] {
    if (this.events[index] === undefined) throw new RangeError("no event at index");
    return [...this.events.slice(0, index), ...this.events.slice(index + 1)];
  }
}
