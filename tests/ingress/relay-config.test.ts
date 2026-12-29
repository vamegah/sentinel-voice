// T-032: Conversation Relay settings and the call cap. Out-of-range values are rejected; the generated
// options are asserted field by field and accepted by the TAC SDK's own TwiML options schema.
import * as fc from "fast-check";
import { VoiceTwiMLOptionsConversationRelaySchema } from "twilio-agent-connect";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/errors/index.js";
import { CallTimers, remainingMs } from "../../src/ingress/call-timer.js";
import { SPEECH_TIMEOUT_MARGIN_MS, SPEECH_TIMEOUT_MS, relaySettingsFor, relayTwimlOptions } from "../../src/ingress/relay-config.js";
import { parseTenantConfig, type TenantConfig } from "../../src/tenancy/config.js";
import { demoTenantConfig } from "../fixtures/tenants.js";
import { ManualScheduler } from "./ingress-harness.js";

const relay = (overrides: Partial<Record<keyof TenantConfig["relay"], unknown>> = {}): TenantConfig["relay"] =>
  ({ interrupt_sensitivity: "low", turn_min_silence_ms: 700, ignore_backchannel: true, dtmf_detection: true, ...overrides }) as TenantConfig["relay"];

function failingPaths(run: () => unknown): readonly string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ValidationError) return error.paths;
    throw error;
  }
  return [];
}

describe("relay settings", () => {
  it("builds the documented <ConversationRelay> options for a tenant", () => {
    const options = relayTwimlOptions(relaySettingsFor(relay(), 300), { welcomeGreeting: "Consent text", actionUrl: "https://voice.example.test/cb" });
    expect(options).toEqual({
      welcomeGreeting: "Consent text",
      actionUrl: "https://voice.example.test/cb",
      interruptible: "any",
      interruptSensitivity: "low",
      ignoreBackchannel: true,
      dtmfDetection: true,
      reportInputDuringAgentSpeech: "dtmf",
      partialPrompts: true,
      speechTimeout: 1000,
      extra: { turnDetection: true, turnMinSilence: 700, applicationReconnect: true },
    });
    expect(VoiceTwiMLOptionsConversationRelaySchema.safeParse(options).success).toBe(true);
  });

  it.each([
    [{ turn_min_silence_ms: 99 }, "relay.turn_min_silence_ms"],
    [{ turn_min_silence_ms: 2001 }, "relay.turn_min_silence_ms"],
    [{ turn_min_silence_ms: 700.5 }, "relay.turn_min_silence_ms"],
    [{ interrupt_sensitivity: "max" }, "relay.interrupt_sensitivity"],
    [{ ignore_backchannel: "yes" }, "relay.ignore_backchannel"],
    [{ dtmf_detection: false }, "relay.dtmf_detection"],
  ])("rejects %j", (override, path) => {
    expect(failingPaths(() => relaySettingsFor(relay(override), 300))).toEqual([path]);
  });

  it.each([29, 301, 0, 60.5])("rejects a call cap of %s seconds", (seconds) => {
    expect(failingPaths(() => relaySettingsFor(relay(), seconds))).toEqual(["maxCallSeconds"]);
  });

  it("names every failing field at once", () => {
    expect(failingPaths(() => relaySettingsFor(relay({ turn_min_silence_ms: 5, interrupt_sensitivity: "x" }), 1))).toEqual([
      "relay.interrupt_sensitivity",
      "relay.turn_min_silence_ms",
      "maxCallSeconds",
    ]);
  });

  it("rejects the same out-of-range values already when the tenant config is loaded", () => {
    expect(() => parseTenantConfig(demoTenantConfig({ relay: relay({ turn_min_silence_ms: 2001 }) }))).toThrow(ValidationError);
    expect(() => parseTenantConfig(demoTenantConfig({ relay: relay({ interrupt_sensitivity: "max" }) }))).toThrow(ValidationError);
  });

  it("keeps speechTimeout in range and at least 300 ms above turnMinSilence for every allowed value", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 100, max: 2000 }), (turnMinSilence) => {
        const settings = relaySettingsFor(relay({ turn_min_silence_ms: turnMinSilence }), 300);
        expect(settings.speechTimeoutMs).toBeGreaterThanOrEqual(SPEECH_TIMEOUT_MS.min);
        expect(settings.speechTimeoutMs).toBeLessThanOrEqual(SPEECH_TIMEOUT_MS.max);
        expect(settings.speechTimeoutMs - turnMinSilence).toBeGreaterThanOrEqual(SPEECH_TIMEOUT_MARGIN_MS);
      }),
    );
  });
});

describe("call cap timers", () => {
  it("computes the time left from the stored call start", () => {
    expect(remainingMs("2027-01-02T10:00:00.000Z", new Date("2027-01-02T10:01:00.000Z"), 300)).toBe(240_000);
    expect(remainingMs("2027-01-02T10:00:00.000Z", new Date("2027-01-02T10:06:00.000Z"), 300)).toBe(-60_000);
    expect(remainingMs("not a date", new Date(), 300)).toBe(0);
  });

  it("runs once per call, ignores a second start, runs at once when overdue, and can be cancelled", () => {
    const scheduler = new ManualScheduler();
    const timers = new CallTimers(scheduler.schedule);
    const fired: string[] = [];
    timers.start("a", 1000, () => fired.push("a"));
    timers.start("a", 5, () => fired.push("a-again"));
    timers.start("b", -50, () => fired.push("b"));
    timers.start("c", 10, () => fired.push("c"));
    timers.cancel("c");
    expect(scheduler.pending.map((entry) => entry.delayMs)).toEqual([1000, 0, 10]);
    scheduler.runAll();
    expect(fired).toEqual(["a", "b"]);
    expect(timers.size).toBe(0);
  });
});
