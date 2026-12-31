// Ingress test harness (T-031): the orchestrator on deterministic fakes, with the live-call registry as its
// telephony output, an in-memory tenant resolver and in-memory secrets. Auth tokens are synthetic strings,
// not Twilio credentials. Requests are signed with the Twilio SDK's own signature function.
import { createHash } from "node:crypto";
import twilio from "twilio";
import { AdmissionControl } from "../../src/abuse/admission.js";
import { InMemorySecrets } from "../../src/adapters/fakes/secrets.js";
import { InMemoryTenantResolver } from "../../src/adapters/fakes/tenants.js";
import { LiveCallRegistry } from "../../src/ingress/relay-output.js";
import { CallOrchestrator } from "../../src/orchestrator/call-orchestrator.js";
import type { LlmResponse } from "../../src/ports/services.js";
import { HandoffExecutor } from "../../src/orchestrator/handoff.js";
import { demoSidA, demoSidB, demoTenantConfig, demoTenantConfigB } from "../fixtures/tenants.js";
import { configA, configB, createHarness, extract } from "../orchestrator/harness.js";

export const publicBaseUrl = new URL("https://voice.example.test");
export const tokenA = "synthetic-auth-token-tenant-a";
export const tokenB = "synthetic-auth-token-tenant-b";
/** An Account SID that is not a tenant (built at runtime, rule 50). */
export const unknownSid = `AC${"0".repeat(31)}9`;
export const callSid = `CA${"0".repeat(31)}1`;
export { demoSidA, demoSidB };

export function createIngressHarness(llm: readonly LlmResponse[] = [extract({ location: "Bay 4 loading dock", hazard_type: "forklift reversing without spotter" })]) {
  const h = createHarness({ llm });
  const liveCalls = new LiveCallRegistry();
  const orchestrator = new CallOrchestrator({ ...h.deps, telephony: liveCalls });
  const tenants = new InMemoryTenantResolver([demoTenantConfig(), demoTenantConfigB()]);
  const secrets = new InMemorySecrets();
  for (const [config, token, label] of [
    [configA, tokenA, "a"],
    [configB, tokenB, "b"],
  ] as const) {
    secrets
      .set(config.tenant_id, config.twilio_credentials.auth_token_ref, token)
      .set(config.tenant_id, config.twilio_credentials.api_key_ref, `synthetic-api-key-${label}`)
      .set(config.tenant_id, config.twilio_credentials.api_secret_ref, `synthetic-api-secret-${label}`);
  }
  const scheduler = new ManualScheduler();
  /** The no-input timer's own timers, so tests of the call cap and keypad pause are not affected by it. */
  const noInputScheduler = new ManualScheduler();
  const admission = new AdmissionControl({
    sessions: h.deps.sessions,
    clock: h.clock,
    audit: h.audit,
    logger: h.deps.logger,
    limits: { callerCallsPerHour: 5, maxConcurrentCalls: 3, maxCallSeconds: 300 },
  });
  const baseDeps = {
    admission,
    handoff: new HandoffExecutor({ sessions: h.deps.sessions, audit: h.audit, notifier: h.notifier, matrixFor: h.deps.matrixFor, logger: h.deps.logger }),
    publicBaseUrl,
    tenants,
    secrets,
    orchestrator,
    liveCalls,
    ids: h.deps.ids,
    logger: h.deps.logger,
    sessions: h.deps.sessions,
    clock: h.clock,
    maxCallSeconds: 300,
    scheduler: scheduler.schedule,
    noInputScheduler: noInputScheduler.schedule,
  };
  return { h, liveCalls, orchestrator, tenants, secrets, scheduler, noInputScheduler, baseDeps };
}

/** Timers that run only when the test says so. */
export class ManualScheduler {
  readonly pending: { delayMs: number; task: () => void; cancelled: boolean }[] = [];
  readonly schedule = (delayMs: number, task: () => void): (() => void) => {
    const entry = { delayMs, task, cancelled: false };
    this.pending.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  /** Runs every timer that is not cancelled, once. */
  runAll(): void {
    for (const entry of this.pending.splice(0)) if (!entry.cancelled) entry.task();
  }
  /** Runs the timers that are not cancelled and were scheduled with this delay. */
  runDelay(delayMs: number): void {
    const due = this.pending.filter((entry) => entry.delayMs === delayMs);
    for (const entry of due) {
      this.pending.splice(this.pending.indexOf(entry), 1);
      if (!entry.cancelled) entry.task();
    }
  }
  get active(): number {
    return this.pending.filter((entry) => !entry.cancelled).length;
  }
  /** Runs the most recently scheduled timer that is not cancelled. Returns its delay. */
  runLatest(): number {
    const entry = this.pending.filter((candidate) => !candidate.cancelled).at(-1);
    if (entry === undefined) throw new Error("no active timer");
    this.pending.splice(this.pending.indexOf(entry), 1);
    entry.task();
    return entry.delayMs;
  }
}

/** X-Twilio-Signature for a form post to the URL. */
export function signForm(token: string, url: string, params: Record<string, string>): string {
  return twilio.getExpectedTwilioSignature(token, url, params);
}

/** URL with bodySHA256 and the signature for a JSON post (INT-09). */
export function signJson(token: string, url: string, raw: string): { url: string; signature: string } {
  const withHash = new URL(url);
  withHash.searchParams.set("bodySHA256", createHash("sha256").update(raw).digest("hex"));
  return { url: withHash.toString(), signature: twilio.getExpectedTwilioSignature(token, withHash.toString(), {}) };
}

export function callbackParams(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AccountSid: demoSidA,
    CallSid: callSid,
    CallStatus: "completed",
    From: "+15005550199",
    To: "+15005550100",
    Direction: "inbound",
    SessionId: `VX${"0".repeat(32)}`,
    SessionStatus: "completed",
    SessionDuration: "35",
    ...overrides,
  };
}
