// Handoff executor (T-040; requirements 4.3 critical handoff; D-01; contracts/schemas/handoff-data.schema.json).
// The orchestrator decides escalation with the rules engine and ends the Conversation Relay session with
// IDs-only handoffData (call-orchestrator.ts startHandoff). This module answers the three Twilio requests
// that follow, each after the ingress has verified its signature and resolved the tenant:
//   1. <Connect action> callback, SessionStatus "ended" with HandoffData: TwiML that dials the tenant's
//      on-call numbers (https://www.twilio.com/docs/voice/twiml/dial, read 2026-12-26):
//        <Dial answerOnBridge="true" callerId=<dialed tenant number> timeout timeLimit action=<dial result>>
//          <Number url=<whisper>>on-call number</Number> (up to 10, rung at once; the first to answer wins)
//   2. <Number url> whisper: TwiML run on the responder's leg after they answer and before the parties are
//      connected; only <Say> here (https://www.twilio.com/docs/voice/twiml/number). The summary is fixed text
//      plus the report's own slot values and the rules-engine level; nothing from the model.
//   3. <Dial action> result with DialCallStatus: "completed" means the responder was connected; anything
//      else is a failed handoff: audited, responder alerted through the notifier, caller told with fixed text.
// Escalated is terminal in the state machine (fsm.ts), so the dial outcome is recorded by audit, not by a
// state change. "Warm transfer" is not claimed until a live call shows the whisper and bridge working (D-01).
import twilio from "twilio";
import { z } from "zod";
import { decideSeverity, type SeverityLevel, type SeverityMatrix } from "../domain/severity.js";
import type { IncidentSlots } from "../domain/slots.js";
import { errorFields, type Logger } from "../observability/log.js";
import type { AuditPort, NotifierPort } from "../ports/services.js";
import type { SessionStorePort } from "../ports/session-store.js";
import type { TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** Mirrors contracts/schemas/handoff-data.schema.json (tests/orchestrator/handoff.test.ts checks both agree). */
export const handoffDataSchema = z
  .object({
    schema_version: z.literal("1.0.0"),
    reason_code: z.enum(["critical_incident", "llm_fallback"]),
    report_id: uuid,
    correlation_id: uuid,
    severity_level: z.enum(["S1", "S2", "S3", "S4"]),
  })
  .strict();
export type HandoffData = z.infer<typeof handoffDataSchema>;

/** Parses the HandoffData string of the callback. Undefined for anything that is not valid handoff data. */
export function parseHandoffData(raw: string): HandoffData | undefined {
  try {
    const result = handoffDataSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** Seconds to ring the responders before the dial counts as unanswered. */
export const DIAL_TIMEOUT_SECONDS = 25;
/** Longest caller-to-responder bridge. The 5-minute cap (D-14) covers the AI call; a safety conversation gets 15. */
export const DIAL_TIME_LIMIT_SECONDS = 900;
const MAX_ON_CALL_NUMBERS = 10;
const SLOT_TEXT_LIMIT = 120;

export const HANDOFF_FAILED_TEXT =
  "I could not reach the on-call responder. They have been alerted and will call you back. Your report has been recorded. Goodbye.";
export const HANDOFF_UNAVAILABLE_TEXT = "Your report has been recorded and the on-call responder has been alerted. Goodbye.";

export interface HandoffUrls {
  readonly whisperUrl: string;
  readonly dialResultUrl: string;
}

export interface HandoffDependencies {
  readonly sessions: SessionStorePort;
  readonly audit: AuditPort;
  readonly notifier: NotifierPort;
  readonly matrixFor: (config: TenantConfig) => SeverityMatrix;
  readonly logger: Logger;
}

function sayAndHangUp(text: string): string {
  const response = new twilio.twiml.VoiceResponse();
  response.say(text);
  response.hangup();
  return response.toString();
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SLOT_TEXT_LIMIT ? `${flat.slice(0, SLOT_TEXT_LIMIT)}` : flat;
}

function auditKey(prefix: string, callSid: string, suffix: string): string {
  return `${prefix}.${callSid.replace(/[^A-Za-z0-9]/g, "").slice(0, 40)}.${suffix}`;
}

export class HandoffExecutor {
  constructor(private readonly deps: HandoffDependencies) {}

  /**
   * TwiML for the end of a session that carried handoff data. Dials only when the handoff data matches the
   * call's own stored session (same report, escalation started), so forged or stale data dials nobody.
   */
  async dialTwiml(context: TenantContext, config: TenantConfig, call: { callSid: string; to: string | undefined; handoffData: string }, urls: HandoffUrls): Promise<string> {
    const log = this.log(context);
    const handoff = parseHandoffData(call.handoffData);
    const stored = await this.deps.sessions.getCall(context, call.callSid);
    const session = stored?.session;
    if (handoff === undefined || session === undefined || session.reportId !== handoff.report_id || (session.fsm.name !== "Escalated" && session.fsm.name !== "Escalating")) {
      log.warn("handoff.data_rejected", { status: session?.fsm.name ?? "no_session" });
      return sayAndHangUp(HANDOFF_UNAVAILABLE_TEXT);
    }
    const callerId = call.to !== undefined && config.phone_numbers.includes(call.to) ? call.to : config.phone_numbers[0];
    const response = new twilio.twiml.VoiceResponse();
    const dial = response.dial({
      answerOnBridge: true,
      timeout: DIAL_TIMEOUT_SECONDS,
      timeLimit: DIAL_TIME_LIMIT_SECONDS,
      action: urls.dialResultUrl,
      method: "POST",
      ...(callerId === undefined ? {} : { callerId }),
    });
    for (const number of config.on_call_numbers.slice(0, MAX_ON_CALL_NUMBERS)) dial.number({ url: urls.whisperUrl, method: "POST" }, number);
    log.info("handoff.dialing", { count: Math.min(config.on_call_numbers.length, MAX_ON_CALL_NUMBERS), severity_level: handoff.severity_level });
    return response.toString();
  }

  /** The whisper for the responder's leg, from the parent call's stored report. Empty TwiML (just connect) if unknown. */
  async whisperTwiml(context: TenantContext, config: TenantConfig, parentCallSid: string | undefined): Promise<string> {
    const stored = parentCallSid === undefined ? undefined : await this.deps.sessions.getCall(context, parentCallSid);
    if (stored === undefined) {
      // The responder is connected anyway: a missing summary must not block a safety call.
      this.log(context).warn("handoff.whisper_without_report");
      return new twilio.twiml.VoiceResponse().toString();
    }
    const { slots, proposedLevel } = stored.session;
    const level = this.levelFor(config, slots, proposedLevel);
    const parts = [`SentinelVoice safety escalation. Severity ${level.split("").join(" ")}.`];
    if (slots.location !== undefined) parts.push(`Location: ${clip(slots.location)}.`);
    if (slots.hazard_type !== undefined) parts.push(`What happened: ${clip(slots.hazard_type)}.`);
    if (slots.immediate_risk !== undefined) parts.push(`Immediate danger: ${slots.immediate_risk === "unknown" ? "not sure" : slots.immediate_risk}.`);
    if (slots.people_involved !== undefined) {
      const injured = slots.people_involved.injured_count;
      parts.push(`People involved: ${String(slots.people_involved.count)}${injured === undefined ? "" : `, ${String(injured)} injured`}.`);
    }
    parts.push("The full report is on the dashboard. Connecting you to the caller now.");
    const response = new twilio.twiml.VoiceResponse();
    response.say(parts.join(" "));
    return response.toString();
  }

  /** Handles the <Dial action> result for the caller's call. */
  async dialResult(context: TenantContext, config: TenantConfig, call: { callSid: string; dialCallStatus: string }): Promise<string> {
    const log = this.log(context);
    const stored = await this.deps.sessions.getCall(context, call.callSid);
    const session = stored?.session;
    const connected = call.dialCallStatus === "completed" || call.dialCallStatus === "answered";
    if (session === undefined) {
      log.warn("handoff.result_without_session", { status: call.dialCallStatus });
      return connected ? new twilio.twiml.VoiceResponse().hangup().toString() : sayAndHangUp(HANDOFF_UNAVAILABLE_TEXT);
    }
    const status = /^[a-z-]{1,20}$/.test(call.dialCallStatus) ? call.dialCallStatus : "unknown";
    try {
      await this.deps.audit.append(context, {
        callId: session.reportId,
        eventType: connected ? "call_ended" : "handoff_failed",
        eventKey: auditKey("dial", call.callSid, connected ? "connected" : "failed"),
        actor: "system",
        payload: { dial_status: status },
      });
    } catch (error) {
      log.error("handoff.audit_failed", errorFields(error));
    }
    if (connected) {
      log.info("handoff.connected");
      const response = new twilio.twiml.VoiceResponse();
      response.hangup();
      return response.toString();
    }
    log.warn("handoff.failed", { status });
    // Alert once per call, also when Twilio retries this request.
    if (await this.deps.sessions.markEventProcessed(context, call.callSid, auditKey("dialfail", call.callSid, "notify"), 3600)) {
      try {
        await this.deps.notifier.notifyResponder(context, {
          reportId: session.reportId,
          correlationId: session.correlationId,
          severityLevel: this.levelFor(config, session.slots, session.proposedLevel),
          reasonCode: "handoff_failed",
        });
      } catch (error) {
        log.error("handoff.notify_failed", errorFields(error));
      }
    }
    return sayAndHangUp(HANDOFF_FAILED_TEXT);
  }

  /** Rules-engine level for the report so far; S1 if it cannot be computed, since this is an escalated call. */
  private levelFor(config: TenantConfig, slots: IncidentSlots, proposedLevel: SeverityLevel | undefined): SeverityLevel {
    try {
      return decideSeverity(slots, this.deps.matrixFor(config), proposedLevel).level;
    } catch {
      return "S1";
    }
  }

  private log(context: TenantContext): Logger {
    return this.deps.logger.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef } });
  }
}
