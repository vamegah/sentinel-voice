// T-031 unit tests: Conversation Relay event mapping, per-call ordering and the live-call telephony output.
import { describe, expect, it } from "vitest";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { ExternalFailureError } from "../../src/errors/index.js";
import { CallQueue } from "../../src/ingress/call-queue.js";
import {
  MAX_PROMPT_CHARACTERS,
  UNREPORTED_SPEECH_CONFIDENCE,
  connectedEvent,
  correlationIdFor,
  dtmfEvent,
  isUsableCallSid,
  sessionEndedEvent,
  speechEvent,
} from "../../src/ingress/relay-events.js";
import { KEYPAD_PAUSE_MS, KeypadPauseTimers } from "../../src/ingress/input.js";
import { LiveCallRegistry, type RelaySink } from "../../src/ingress/relay-output.js";
import { ManualScheduler } from "./ingress-harness.js";

const ids = () => new SequentialIds("9e8d7c6b-5a4f-4e3d-9c2b");

describe("relay event mapping", () => {
  it("maps setup, speech and keypresses to orchestrator events with unique IDs", () => {
    const generator = ids();
    const connected = connectedEvent(generator);
    const speech = speechEvent(generator, "  forklift at bay four  ");
    expect(connected).toMatchObject({ kind: "connected", admitted: true });
    expect(speech).toMatchObject({ kind: "speech", text: "forklift at bay four", confidence: UNREPORTED_SPEECH_CONFIDENCE });
    expect(connected.eventId).not.toBe(speech?.eventId);
    expect(connected.eventId).toMatch(/^[A-Za-z0-9_.:-]{1,128}$/);
  });

  it("drops empty prompts and cuts long ones", () => {
    expect(speechEvent(ids(), "   ")).toBeUndefined();
    const long = speechEvent(ids(), "a".repeat(5000));
    expect(long?.kind === "speech" ? long.text.length : 0).toBe(MAX_PROMPT_CHARACTERS);
  });

  it.each(["1", "0", "*", "#", "D"])("accepts the keypress %s", (digit) => {
    expect(dtmfEvent(ids(), digit)).toMatchObject({ kind: "dtmf", digits: digit });
  });

  it.each(["12", "", "x", 1, undefined])("ignores the keypress value %j", (digit) => {
    expect(dtmfEvent(ids(), digit)).toBeUndefined();
  });

  it("gives a repeated callback the same event ID, and a different callback another", () => {
    const first = sessionEndedEvent({ callSid: "CA01", sessionId: "VX01", sessionStatus: "completed" });
    expect(sessionEndedEvent({ callSid: "CA01", sessionId: "VX01", sessionStatus: "completed" })).toEqual(first);
    expect(sessionEndedEvent({ callSid: "CA01", sessionId: "VX01", sessionStatus: "failed" }).eventId).not.toBe(first.eventId);
    expect(first.kind).toBe("ended");
  });

  it("derives one stable UUID-shaped correlation ID per tenant and call", () => {
    const tenant = "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10";
    const id = correlationIdFor(tenant, "CA01");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(correlationIdFor(tenant, "CA01")).toBe(id);
    expect(correlationIdFor(tenant, "CA02")).not.toBe(id);
    expect(correlationIdFor("7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21", "CA01")).not.toBe(id);
  });

  it("accepts only letters and digits as a call SID key", () => {
    expect(isUsableCallSid("CA0123abc")).toBe(true);
    for (const bad of ["", "CA 01", "CA01:evil", "x", 42, "C".repeat(65)]) expect(isUsableCallSid(bad)).toBe(false);
  });
});

describe("CallQueue", () => {
  it("runs one call's tasks in order and does not block other calls", async () => {
    const queue = new CallQueue();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = queue.run("a", async () => {
      await gate;
      order.push("a1");
    });
    const next = queue.run("a", () => {
      order.push("a2");
      return Promise.resolve();
    });
    await queue.run("b", () => {
      order.push("b1");
      return Promise.resolve();
    });
    release();
    await Promise.all([slow, next]);
    expect(order).toEqual(["b1", "a1", "a2"]);
  });

  it("keeps running a call's later tasks after one fails, and forgets idle calls", async () => {
    const queue = new CallQueue();
    const failed = queue.run("a", () => Promise.reject(new Error("boom")));
    const later = queue.run("a", () => Promise.resolve("ok"));
    await expect(failed).rejects.toThrow("boom");
    await expect(later).resolves.toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queue.size).toBe(0);
  });
});

class RecordingSink implements RelaySink {
  readonly sent: { type: "text" | "end"; value: string | undefined }[] = [];
  sendText(text: string): Promise<void> {
    this.sent.push({ type: "text", value: text });
    return Promise.resolve();
  }
  sendEnd(handoffData: string | undefined): Promise<void> {
    this.sent.push({ type: "end", value: handoffData });
    return Promise.resolve();
  }
}

describe("KeypadPauseTimers", () => {
  it("restarts on each digit, stops on # or *, and fires once after a pause", () => {
    const scheduler = new ManualScheduler();
    const timers = new KeypadPauseTimers(scheduler.schedule);
    let fired = 0;
    const onPause = () => {
      fired += 1;
    };
    timers.keyPressed("tok_CALL0000000000000001", "0", onPause);
    timers.keyPressed("tok_CALL0000000000000001", "4", onPause);
    expect(scheduler.active).toBe(1);
    expect(scheduler.pending.at(-1)?.delayMs).toBe(KEYPAD_PAUSE_MS);
    scheduler.runAll();
    expect(fired).toBe(1);
    timers.keyPressed("tok_CALL0000000000000001", "4", onPause);
    timers.keyPressed("tok_CALL0000000000000001", "#", onPause);
    timers.keyPressed("tok_CALL0000000000000002", "*", onPause);
    expect(scheduler.active).toBe(0);
    timers.keyPressed("tok_CALL0000000000000001", "7", onPause);
    timers.cancel("tok_CALL0000000000000001");
    scheduler.runAll();
    expect(fired).toBe(1);
    expect(timers.size).toBe(0);
  });
});

describe("LiveCallRegistry", () => {
  const greeting = "This call is recorded as a safety report. Press 1 or say yes to continue.";

  it("does not repeat the welcome greeting, and queues text until the socket can carry it", async () => {
    const registry = new LiveCallRegistry();
    const sink = new RecordingSink();
    registry.open("tok_CALL0000000000000001", sink, { welcomeGreeting: greeting });
    await registry.send("tok_CALL0000000000000001", { kind: "say", text: greeting });
    await registry.send("tok_CALL0000000000000001", { kind: "say", text: "Please say or enter your four-digit employee ID." });
    expect(sink.sent).toEqual([]);
    await registry.markConnected("tok_CALL0000000000000001");
    await registry.send("tok_CALL0000000000000001", { kind: "say", text: greeting });
    expect(sink.sent).toEqual([
      { type: "text", value: "Please say or enter your four-digit employee ID." },
      { type: "text", value: greeting },
    ]);
  });

  it("speaks a first prompt that is not the greeting", async () => {
    const registry = new LiveCallRegistry();
    const sink = new RecordingSink();
    registry.open("tok_CALL0000000000000001", sink, { welcomeGreeting: greeting });
    await registry.markConnected("tok_CALL0000000000000001");
    await registry.send("tok_CALL0000000000000001", { kind: "say", text: "Sorry, something went wrong with this call. Please call again." });
    expect(sink.sent).toHaveLength(1);
  });

  it("ends the session with handoff data, ignores input-mode changes, and keeps one entry on a reconnect setup", async () => {
    const registry = new LiveCallRegistry();
    const sink = new RecordingSink();
    registry.open("tok_CALL0000000000000001", sink, { welcomeGreeting: greeting });
    registry.open("tok_CALL0000000000000001", new RecordingSink(), { welcomeGreeting: greeting });
    await registry.send("tok_CALL0000000000000001", { kind: "set_input_mode", mode: "dtmf" });
    await registry.send("tok_CALL0000000000000001", { kind: "end", handoffData: '{"report_id":"x"}' });
    expect(sink.sent).toEqual([{ type: "end", value: '{"report_id":"x"}' }]);
    expect(registry.size).toBe(1);
  });

  it("fails sends for a call it does not hold, including after the socket closed", async () => {
    const registry = new LiveCallRegistry();
    registry.open("tok_CALL0000000000000001", new RecordingSink(), { welcomeGreeting: greeting });
    registry.close("tok_CALL0000000000000001");
    await expect(registry.send("tok_CALL0000000000000001", { kind: "say", text: "hello" })).rejects.toBeInstanceOf(ExternalFailureError);
    expect(registry.has("tok_CALL0000000000000001")).toBe(false);
  });
});
