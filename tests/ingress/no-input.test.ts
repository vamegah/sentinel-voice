// A-D1 / R-07 unit tests: the no-input timer, the partial-prompt check and the live-call output observer.
import { describe, expect, it } from "vitest";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { ESTIMATED_MS_PER_WORD, NO_INPUT_MS, NoInputTimers, estimateSpeechMs } from "../../src/ingress/no-input.js";
import { isPartialPromptMessage, silenceEvent } from "../../src/ingress/relay-events.js";
import { LiveCallRegistry, type RelaySink } from "../../src/ingress/relay-output.js";
import type { OutboundAction } from "../../src/ports/telephony.js";
import { ManualScheduler } from "./ingress-harness.js";

describe("speech length estimate", () => {
  it("counts words, not characters, and gives zero for empty text", () => {
    expect(estimateSpeechMs("")).toBe(0);
    expect(estimateSpeechMs("   ")).toBe(0);
    expect(estimateSpeechMs("Are you still there?")).toBe(4 * ESTIMATED_MS_PER_WORD);
    expect(estimateSpeechMs("  Where   did this\nhappen? ")).toBe(4 * ESTIMATED_MS_PER_WORD);
  });
});

describe("no-input timer", () => {
  it("fires the no-input period after the estimated end of speech, once", () => {
    const scheduler = new ManualScheduler();
    const timers = new NoInputTimers(scheduler.schedule);
    let fired = 0;
    timers.spoke("call-1", "Where did this happen?", 1_000, () => (fired += 1));
    expect(scheduler.pending.at(-1)?.delayMs).toBe(4 * ESTIMATED_MS_PER_WORD + NO_INPUT_MS);
    expect(timers.has("call-1")).toBe(true);
    scheduler.runAll();
    expect(fired).toBe(1);
    expect(timers.has("call-1")).toBe(false);
  });

  it("adds text said while earlier text is still playing, and keeps one timer per call", () => {
    const scheduler = new ManualScheduler();
    const timers = new NoInputTimers(scheduler.schedule, 5_000);
    timers.spoke("call-1", "one two three four five", 10_000, () => undefined); // speaking until 12 000
    timers.spoke("call-1", "six seven", 11_000, () => undefined); // starts at 12 000, ends 12 800
    expect(scheduler.active).toBe(1);
    expect(scheduler.pending.at(-1)?.delayMs).toBe(12_800 + 5_000 - 11_000);
    // Text after the earlier text ended starts from now.
    timers.spoke("call-1", "eight", 20_000, () => undefined);
    expect(scheduler.pending.at(-1)?.delayMs).toBe(400 + 5_000);
    expect(scheduler.active).toBe(1);
  });

  it("stops on caller input and forgets the estimated speech, so a later prompt starts from now", () => {
    const scheduler = new ManualScheduler();
    const timers = new NoInputTimers(scheduler.schedule, 5_000);
    let fired = 0;
    timers.spoke("call-1", "one two three four five", 0, () => (fired += 1));
    timers.cancel("call-1");
    expect(scheduler.active).toBe(0);
    scheduler.runAll();
    expect(fired).toBe(0);
    timers.spoke("call-1", "", 1_000, () => (fired += 1));
    expect(scheduler.pending.at(-1)?.delayMs).toBe(5_000);
  });

  it("keeps calls apart", () => {
    const scheduler = new ManualScheduler();
    const timers = new NoInputTimers(scheduler.schedule);
    const fired: string[] = [];
    timers.spoke("call-1", "hello", 0, () => fired.push("call-1"));
    timers.spoke("call-2", "hello", 0, () => fired.push("call-2"));
    timers.cancel("call-1");
    scheduler.runAll();
    expect(fired).toEqual(["call-2"]);
    expect(timers.size).toBe(0);
  });
});

describe("partial prompt check", () => {
  it("accepts only a prompt message with last false, as text or a buffer", () => {
    const partial = JSON.stringify({ type: "prompt", voicePrompt: "it was", last: false });
    expect(isPartialPromptMessage(partial)).toBe(true);
    expect(isPartialPromptMessage(Buffer.from(partial))).toBe(true);
    expect(isPartialPromptMessage(JSON.stringify({ type: "prompt", voicePrompt: "it was", last: true }))).toBe(false);
    expect(isPartialPromptMessage(JSON.stringify({ type: "prompt", voicePrompt: "it was" }))).toBe(false);
    expect(isPartialPromptMessage(JSON.stringify({ type: "dtmf", digit: "1", last: false }))).toBe(false);
    expect(isPartialPromptMessage("not json")).toBe(false);
    expect(isPartialPromptMessage("null")).toBe(false);
    expect(isPartialPromptMessage(42)).toBe(false);
  });

  it("does not parse an oversized message", () => {
    const big = JSON.stringify({ type: "prompt", voicePrompt: "x".repeat(20 * 1024), last: false });
    expect(isPartialPromptMessage(big)).toBe(false);
  });

  it("builds a silence event with a relay event ID", () => {
    expect(silenceEvent(new SequentialIds("9e8d7c6b-5a4f-4e3d-9c2b"))).toMatchObject({ kind: "silence", eventId: expect.stringMatching(/^cr\./) as unknown });
  });
});

describe("live call output observer", () => {
  it("is told about every say and end, including a skipped greeting and queued text", async () => {
    const sent: string[] = [];
    const sink: RelaySink = { sendText: (text) => Promise.resolve(void sent.push(text)), sendEnd: () => Promise.resolve() };
    const seen: OutboundAction[] = [];
    const registry = new LiveCallRegistry();
    registry.open("call-1", sink, { welcomeGreeting: "Consent", onOutput: (action) => seen.push(action) });
    await registry.send("call-1", { kind: "say", text: "Consent" }); // spoken by the TwiML greeting
    await registry.send("call-1", { kind: "say", text: "Queued" }); // socket not ready yet
    await registry.send("call-1", { kind: "end" });
    expect(seen).toEqual([{ kind: "say", text: "Consent" }, { kind: "say", text: "Queued" }, { kind: "end" }]);
    expect(sent).toEqual([]);
  });
});
