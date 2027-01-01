// Call orchestrator (T-023; design Architecture and Components, requirements 4.1 to 4.4).
// For each normalized inbound event it:
//   1. drops duplicate deliveries (session store event IDs),
//   2. loads the call session from the shared store (D-16: no instance-local state),
//   3. turns the event into a state-machine event, computing guard facts with domain functions
//      (consent and ID rules, identity check, LLM tool validation, rules engine, slot completeness),
//   4. applies the transition and runs its effects in order, feeding follow-up events back to the machine,
//   5. writes the session back with a version check.
// Ordering invariant (D-11): every effect list is run in order and stops at a failed audit write, so no
// confirmation or ticket happens before the audit record of the preceding step is committed.
import { createHash } from "node:crypto";
import { decideEscalation, notifyResponderOnTicketFailure } from "../domain/escalation.js";
import { ticketIdempotencyKey } from "../domain/idempotency-keys.js";
import { createRedactor } from "../domain/redact.js";
import { decideSeverity, moreSevere, type SeverityDecision, type SeverityLevel, type SeverityMatrix } from "../domain/severity.js";
import { finalizeSlots, isComplete, mergeSlots, missingSlots, validateSlotUpdate, type CompleteIncidentSlots, type IncidentSlots, type SlotUpdate } from "../domain/slots.js";
import { ExternalTimeoutError, InvalidTransitionError } from "../errors/index.js";
import { afterFailedAttempt } from "../domain/ticket-retry.js";
import type { Context } from "@opentelemetry/api";
import { errorFields, type Logger } from "../observability/log.js";
import { CallMetrics, ticketAgeSeconds } from "../observability/metrics.js";
import { CallTracing, type SpanAttributes, type Stage, type StageSpan } from "../observability/trace.js";
import type { ClockPort } from "../ports/clock.js";
import type { IdPort } from "../ports/id.js";
import type { IdempotencyPort } from "../ports/idempotency.js";
import type {
  AuditPort,
  CallRecordPort,
  IdentityPort,
  LlmPort,
  NotifierPort,
  ReportStorePort,
  TicketLedgerPort,
  TicketPort,
  TranscriptStorePort,
} from "../ports/services.js";
import type { CallSession, SessionStorePort } from "../ports/session-store.js";
import type { InboundCallEvent, TelephonyOutputPort } from "../ports/telephony.js";
import type { TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";
import {
  initialCallState,
  isTerminal,
  recoverFromInvalidTransition,
  transition,
  type CallEvent,
  type CallState,
  type Effect,
  type MachineLimits,
} from "./fsm.js";
import { extractEmployeeId, interpretYesNo, isUnclearSpeech } from "./interpret.js";
import { expectationFor, immediateRiskFromKey, peopleCountFromKeys, pressKey } from "./keypad.js";
import { promptText } from "./prompts.js";
import { interpretToolCalls, toolsForState } from "./tools.js";

/** Threat-model F-04 default, approved by the owner 2026-12-31: high enough not to block judges. */
export const DEFAULT_TENANT_FAILED_ID_CHECKS_PER_HOUR = 30;
const TENANT_ID_FAILURES_KEY = "tenant_failed_id_checks";
const TENANT_ID_THROTTLE_FLAG = "tenant_id_checks_throttled";
const HOUR_SECONDS = 3600;
export interface OrchestratorDependencies {
  readonly identity: IdentityPort;
  readonly calls: CallRecordPort;
  readonly llm: LlmPort;
  readonly ticketing: TicketPort;
  /** Durable ticket state (T-042): stored before the first send, then acked, retrying or dead. */
  readonly tickets: TicketLedgerPort;
  readonly audit: AuditPort;
  readonly notifier: NotifierPort;
  readonly telephony: TelephonyOutputPort;
  readonly sessions: SessionStorePort;
  readonly idempotency: IdempotencyPort;
  readonly reports: ReportStorePort;
  readonly transcripts: TranscriptStorePort;
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger: Logger;
  /** The tenant's severity matrix for the version in its config (D-02). */
  readonly matrixFor: (config: TenantConfig) => SeverityMatrix;
  readonly limits: MachineLimits;
  /** Speech below this confidence is treated as low confidence. */
  readonly minSpeechConfidence: number;
  /** Ticket delivery attempts during the call before the ticket is left to the retry worker (T-042; 1 in the service). */
  readonly maxTicketAttempts: number;
  /** D-03: an employee ID is locked for 15 minutes after the maximum failed attempts. */
  readonly employeeLockSeconds: number;
  /**
   * Threat-model F-04: employee IDs not found per tenant per hour (SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR).
   * Once reached, the tenant's ID checks stop for an hour. Defaults to DEFAULT_TENANT_FAILED_ID_CHECKS_PER_HOUR.
   */
  readonly tenantFailedIdChecksPerHour?: number;
  /** Session, event-dedupe and counter lifetime: at least the maximum call length. */
  readonly sessionTtlSeconds: number;
  /** Lifecycle spans (T-053). Defaults to the global tracer, which records nothing until export is configured. */
  readonly tracing?: CallTracing;
  /** Metrics (T-054). Defaults to the global meter at construction, a no-op until export is started. */
  readonly metrics?: CallMetrics;
  /** Monotonic milliseconds for the turn latency histogram (tests pass a fake). Defaults to performance.now. */
  readonly monotonicMs?: () => number;
}

export type HandleOutcome =
  | { readonly status: "handled"; readonly state: CallState["name"] }
  | { readonly status: "duplicate" }
  | { readonly status: "ignored"; readonly reason: "no_session" | "terminal" }
  | { readonly status: "conflict" };

interface Working {
  session: CallSession;
  severity?: SeverityDecision;
  completeSlots?: CompleteIncidentSlots;
  ended: boolean;
  /** Context of the innermost open span; stage spans of this event are its children. */
  span: Context;
  /** When a final caller transcript arrived (monotonic ms); cleared once the first response text is sent. */
  turnStartedMs?: number;
  /** Tenant token, for metric labels. */
  tenantRef?: string;
}

function tokenFor(prefix: string, value: string): string {
  return `tok_${createHash("sha256").update(`${prefix}:${value}`).digest("hex").slice(0, 32)}`;
}

type Assembled = { readonly status: "complete"; readonly entry: string } | { readonly status: "pending" } | { readonly status: "ignored" };

/** The session with its keypad buffer set, or removed when empty. */
function withKeypadBuffer(session: CallSession, buffer: string): CallSession {
  const copy: { -readonly [K in keyof CallSession]: CallSession[K] } = { ...session };
  if (buffer === "") delete copy.keypadBuffer;
  else copy.keypadBuffer = buffer;
  return copy;
}

/** A keypad slot answer, validated like any other slot update. Undefined when the keys did not give a valid value. */
function keypadUpdate(raw: Record<string, unknown>): SlotUpdate | undefined {
  const values = Object.values(raw);
  if (values.some((value) => value === undefined || (typeof value === "object" && value !== null && Object.values(value).includes(undefined)))) return undefined;
  try {
    return validateSlotUpdate(raw);
  } catch {
    return undefined;
  }
}

export type TicketSendResult = { readonly outcome: "acked"; readonly reference: string } | { readonly outcome: "timeout" | "error" };

/**
 * One delivery attempt of a stored ticket body, under its idempotency key (the receiver and the idempotency
 * store both deduplicate, so a retry after a lost acknowledgement still gives one ticket). Never throws.
 */
export async function sendTicket(
  deps: Pick<OrchestratorDependencies, "idempotency" | "ticketing">,
  context: TenantContext,
  payload: Readonly<Record<string, unknown>>,
  idempotencyKey: string,
): Promise<TicketSendResult> {
  try {
    const { result } = await deps.idempotency.run(context, "ticket_create", idempotencyKey, () => deps.ticketing.create(context, payload, idempotencyKey));
    return { outcome: "acked", reference: result.reference };
  } catch (error) {
    return { outcome: error instanceof ExternalTimeoutError ? "timeout" : "error" };
  }
}

/** The opaque call reference the orchestrator uses for a call (session.callRef and TelephonyOutputPort.send). */
export function callRefFor(tenantId: string, callSid: string): string {
  return tokenFor("call", `${tenantId}:${callSid}`);
}

function auditKey(eventId: string, suffix = ""): string {
  const base = eventId.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 56);
  return suffix === "" ? base : `${base}.${suffix}`;
}

export class CallOrchestrator {
  private readonly tracing: CallTracing;
  private readonly metrics: CallMetrics;
  private readonly monotonicMs: () => number;

  constructor(private readonly deps: OrchestratorDependencies) {
    this.tracing = deps.tracing ?? new CallTracing();
    this.metrics = deps.metrics ?? new CallMetrics();
    this.monotonicMs = deps.monotonicMs ?? (() => performance.now());
  }

  /** Runs fn in a child span of the current one; child stages started inside fn nest under it. */
  private async stage<T>(work: Working, stage: Stage, attributes: SpanAttributes, fn: (span: StageSpan) => Promise<T>): Promise<T> {
    const parent = work.span;
    return await this.tracing.inSpan(stage, parent, attributes, async (span) => {
      work.span = span.context;
      try {
        return await fn(span);
      } finally {
        work.span = parent;
      }
    });
  }

  private stageSync<T>(work: Working, stage: Stage, attributes: SpanAttributes, fn: (span: StageSpan) => T): T {
    return this.tracing.inSpanSync(stage, work.span, attributes, fn);
  }

  /** An audit write in its own span (T-053 stage audit_write). */
  private async appendAudit(context: TenantContext, work: Working, input: Parameters<AuditPort["append"]>[1]): Promise<void> {
    await this.stage(work, "audit_write", { audit_event: input.eventType }, async () => {
      try {
        await this.deps.audit.append(context, input);
      } catch (error) {
        this.metrics.auditWriteFailed(context.tenantRef);
        throw error;
      }
    });
  }

  /**
   * Handles one inbound event. Delivery semantics (M1 finding F-1): a duplicate of an event that was handled
   * and written is dropped; an event whose handling threw, or whose session write lost a version race, is
   * unmarked so a redelivery is processed again. Side effects that may repeat on redelivery are idempotent
   * (audit event keys, ticket idempotency keys, call start by call SID).
   */
  async handle(context: TenantContext, config: TenantConfig, callSid: string, inbound: InboundCallEvent): Promise<HandleOutcome> {
    const { deps } = this;
    const callRef = callRefFor(context.tenantId, callSid);
    return await this.tracing.inSpan<HandleOutcome>("inbound", this.tracing.callContext(callRef), { tenant_ref: context.tenantRef, call_ref: callRef, event_kind: inbound.kind }, async (span) => {
      if (!(await deps.sessions.markEventProcessed(context, callSid, inbound.eventId, deps.sessionTtlSeconds))) {
        span.set({ outcome: "duplicate" });
        return { status: "duplicate" } as const;
      }
      let outcome: HandleOutcome;
      try {
        outcome = await this.handleMarked(context, config, callSid, inbound, span.context);
      } catch (error) {
        await this.unmark(context, callSid, inbound.eventId);
        throw error;
      }
      if (outcome.status === "conflict") await this.unmark(context, callSid, inbound.eventId);
      span.set({ outcome: outcome.status, ...(outcome.status === "handled" ? { to_state: outcome.state } : {}) });
      return outcome;
    });
  }

  private async unmark(context: TenantContext, callSid: string, eventId: string): Promise<void> {
    try {
      await this.deps.sessions.clearEventProcessed(context, callSid, eventId);
    } catch (error) {
      this.deps.logger.error("call.event_unmark_failed", errorFields(error));
    }
  }

  private async handleMarked(context: TenantContext, config: TenantConfig, callSid: string, inbound: InboundCallEvent, span: Context): Promise<HandleOutcome> {
    const { deps } = this;
    const startedMs = this.monotonicMs();
    const stored = await deps.sessions.getCall(context, callSid);
    let session: CallSession;
    let version: number;
    if (stored === undefined) {
      if (inbound.kind !== "connected") return { status: "ignored", reason: "no_session" };
      const startedAt = deps.clock.now();
      // The call ID is also the report ID. A retried first event gets the ID stored for this call SID.
      const callId = await deps.calls.startCall(context, { proposedCallId: deps.ids.newId(), callSid, startedAt });
      session = {
        callRef: callRefFor(context.tenantId, callSid),
        correlationId: context.correlationId,
        reportId: callId,
        fsm: initialCallState,
        slots: {},
        transcriptSeq: 0,
        startedAt: startedAt.toISOString(),
      };
      version = 0;
    } else {
      session = stored.session;
      version = stored.version;
    }
    if (isTerminal(session.fsm.name)) return { status: "ignored", reason: "terminal" };

    const log = deps.logger.child({ correlationId: session.correlationId, fields: { call_ref: session.callRef, tenant_ref: context.tenantRef } });
    // SLO-1 (D-11) starts when a final caller transcript arrives during collection or confirmation.
    const turn = inbound.kind === "speech" && (session.fsm.name === "Collecting" || session.fsm.name === "Confirming");
    const work: Working = { session, ended: false, span, tenantRef: context.tenantRef, ...(turn ? { turnStartedMs: startedMs } : {}) };
    const machineEvent = await this.toMachineEvent(context, config, work, inbound, log);
    if (machineEvent !== undefined) await this.apply(context, config, work, machineEvent, inbound.eventId, log);

    const put = await deps.sessions.putCall(context, callSid, work.session, version, deps.sessionTtlSeconds);
    if (!put.ok) {
      log.warn("call.session_conflict", { state: work.session.fsm.name });
      return { status: "conflict" };
    }
    if (isTerminal(work.session.fsm.name)) {
      // Bookkeeping only: the report, audit trail and session are already written, so a failure here is
      // logged and does not undo the call outcome.
      try {
        await deps.calls.finishCall(context, work.session.reportId, work.session.fsm.name, deps.clock.now());
      } catch (error) {
        log.error("call.finish_record_failed", { state: work.session.fsm.name, ...errorFields(error) });
      }
    }
    return { status: "handled", state: work.session.fsm.name };
  }

  /** Maps an inbound event to a machine event. Returns undefined when the event only needs a re-prompt. */
  private async toMachineEvent(
    context: TenantContext,
    config: TenantConfig,
    work: Working,
    inbound: InboundCallEvent,
    log: Logger,
  ): Promise<CallEvent | undefined> {
    const state = work.session.fsm.name;
    if (inbound.kind === "ended") return { type: "call_ended" };
    if (inbound.kind === "ws_dropped") return { type: "ws_dropped", reconnectValid: inbound.reconnectValid };
    if (inbound.kind === "interrupt") return undefined;
    if (inbound.kind === "connected") return state === "Ringing" ? { type: "call_connected", admitted: inbound.admitted } : undefined;

    if (inbound.kind === "dtmf") {
      // Assemble single keypresses into an entry (keypad.ts). Nothing happens until the entry is complete.
      const assembled = this.assembleKeys(work, inbound.digits);
      if (assembled.status === "pending") return undefined;
      if (assembled.status === "ignored") {
        // A digit where the question takes no keypad answer re-asks the question; # and * do nothing.
        if (state === "Collecting" && /[0-9]/.test(inbound.digits)) await this.say(work, "next_slot", config);
        return undefined;
      }
      inbound = { ...inbound, digits: assembled.entry };
    } else if (inbound.kind === "speech" && work.session.keypadBuffer !== undefined) {
      // Speaking abandons a partial keypad entry.
      work.session = withKeypadBuffer(work.session, "");
    }

    switch (state) {
      case "ConsentPending":
        return this.stageSync(work, "consent", { state, event_kind: inbound.kind }, (span): CallEvent => {
          if (inbound.kind === "silence") {
            span.set({ outcome: "timeout" });
            return { type: "consent_timeout" };
          }
          const answer = interpretYesNo(inbound.kind === "dtmf" ? { kind: "dtmf", digits: inbound.digits } : { kind: "speech", text: inbound.text });
          span.set({ outcome: answer });
          return answer === "yes" ? { type: "consent_ack" } : answer === "no" ? { type: "consent_decline" } : { type: "consent_timeout" };
        });
      case "Authenticating": {
        if (inbound.kind === "silence") {
          await this.say(work, "ask_employee_id", config);
          return undefined;
        }
        return await this.stage(work, "auth", { state, event_kind: inbound.kind }, async (span): Promise<CallEvent> => {
          const employeeId = extractEmployeeId(inbound.kind === "dtmf" ? { kind: "dtmf", digits: inbound.digits } : { kind: "speech", text: inbound.text });
          if (employeeId === undefined) {
            span.set({ outcome: "unrecognized" });
            this.metrics.authFailed(context.tenantRef, "unrecognized");
            return { type: "id_input", matched: false };
          }
          // F-04: checked before the ID is recorded on the session, so failures while throttled do not lock the ID.
          if (await this.deps.sessions.hasFlag(context, TENANT_ID_THROTTLE_FLAG)) {
            log.warn("auth.tenant_throttled");
            span.set({ outcome: "tenant_throttled" });
            this.metrics.authFailed(context.tenantRef, "tenant_throttled");
            return { type: "id_input", matched: false };
          }
          const idHash = createHash("sha256").update(`employee-id:${context.tenantId}:${employeeId}`).digest("hex");
          work.session = { ...work.session, lastEmployeeIdHash: idHash };
          if (await this.deps.sessions.hasFlag(context, `idlock:${idHash}`)) {
            log.warn("auth.locked_id_used");
            span.set({ outcome: "locked" });
            this.metrics.authFailed(context.tenantRef, "locked");
            return { type: "id_input", matched: false };
          }
          const result = await this.deps.identity.verify(context, employeeId);
          if (result.matched) work.session = { ...work.session, employeeToken: result.employeeToken };
          span.set({ outcome: result.matched ? "matched" : "not_matched" });
          if (!result.matched) {
            this.metrics.authFailed(context.tenantRef, "not_matched");
            const failures = await this.deps.sessions.incrementCounter(context, TENANT_ID_FAILURES_KEY, HOUR_SECONDS);
            if (failures >= (this.deps.tenantFailedIdChecksPerHour ?? DEFAULT_TENANT_FAILED_ID_CHECKS_PER_HOUR)) {
              await this.deps.sessions.setFlag(context, TENANT_ID_THROTTLE_FLAG, HOUR_SECONDS);
              log.warn("auth.tenant_throttle_started", { failed_checks: failures });
            }
          }
          return { type: "id_input", matched: result.matched };
        });
      }
      case "Collecting":
        return await this.stage(work, "turn", { state, event_kind: inbound.kind }, async () => await this.collectingEvent(context, config, work, inbound, log));
      case "Confirming": {
        if (inbound.kind === "silence") {
          await this.say(work, "read_back", config);
          return undefined;
        }
        const answer = interpretYesNo(inbound.kind === "dtmf" ? { kind: "dtmf", digits: inbound.digits } : { kind: "speech", text: inbound.text });
        if (answer === "yes") return { type: "caller_confirms", complete: isComplete(work.session.slots) };
        if (answer === "no") return { type: "caller_corrects" };
        await this.say(work, "read_back", config);
        return undefined;
      }
      default:
        return undefined;
    }
  }

  private async collectingEvent(
    context: TenantContext,
    config: TenantConfig,
    work: Working,
    inbound: InboundCallEvent,
    log: Logger,
  ): Promise<CallEvent | undefined> {
    if (inbound.kind === "silence") return { type: "silence_timeout" };
    if (inbound.kind === "dtmf") {
      // A complete keypad answer (DTMF mode, keypad.ts) for the next missing slot.
      const next = missingSlots(work.session.slots)[0];
      const update: SlotUpdate | undefined =
        next === "immediate_risk"
          ? keypadUpdate({ immediate_risk: immediateRiskFromKey(inbound.digits) })
          : next === "people_involved"
            ? keypadUpdate({ people_involved: { count: peopleCountFromKeys(inbound.digits) } })
            : undefined;
      if (update === undefined) {
        await this.say(work, "next_slot", config);
        return undefined;
      }
      return this.afterSlotUpdate(config, work, update, log);
    }
    if (inbound.kind !== "speech") return undefined;
    if (inbound.confidence < this.deps.minSpeechConfidence || isUnclearSpeech(inbound.text)) return { type: "low_confidence" };

    const redactor = createRedactor(await this.deps.identity.directoryNames(context));
    const redacted = redactor(inbound.text).text;
    const seq = work.session.transcriptSeq + 1;
    const now = this.deps.clock.now();
    await this.deps.transcripts.appendSegment(context, {
      callId: work.session.reportId,
      seq,
      text: redacted,
      at: now,
      expiresAt: new Date(now.getTime() + config.retention.transcripts_days * 86_400_000),
    });
    work.session = { ...work.session, transcriptSeq: seq };

    const interpretation = await this.stage(work, "extraction", {}, async (span) => {
      try {
        const allowedTools = toolsForState(work.session.fsm.name);
        const response = await this.deps.llm.propose(context, { turn: redacted, missingSlots: missingSlots(work.session.slots), allowedTools: [...allowedTools] });
        const result = interpretToolCalls(response, allowedTools);
        span.set({ outcome: result.usable ? "usable" : "unusable", count: result.rejected });
        return result;
      } catch (error) {
        // The call recovers with a re-prompt; the span still records the failure.
        log.warn("llm.failed", errorFields(error));
        span.fail(error);
        return undefined;
      }
    });
    if (interpretation === undefined) return { type: "low_confidence" };
    if (interpretation.rejected > 0) log.warn("llm.tool_calls_rejected", { count: interpretation.rejected });
    if (!interpretation.usable) return { type: "low_confidence" };

    return this.afterSlotUpdate(config, work, interpretation.slotUpdate, log, interpretation.proposedLevel);
  }

  /** Applies validated keypresses to the call's keypad buffer (keypad.ts). */
  private assembleKeys(work: Working, keys: string): Assembled {
    const expectation = expectationFor(work.session.fsm, work.session.slots);
    let buffer = work.session.keypadBuffer ?? "";
    let outcome: Assembled = { status: "ignored" };
    for (const key of keys) {
      const result = pressKey(buffer, key, expectation);
      buffer = result.buffer;
      if (result.status === "complete") {
        outcome = { status: "complete", entry: result.entry };
        break;
      }
      if (result.status === "pending") outcome = { status: "pending" };
    }
    work.session = withKeypadBuffer(work.session, buffer);
    return outcome;
  }

  /** Merges a validated slot update, decides severity with the rules engine and returns the utterance event. */
  private afterSlotUpdate(config: TenantConfig, work: Working, update: SlotUpdate, log: Logger, proposed?: SeverityLevel): CallEvent {
    return this.stageSync(work, "rules", {}, (span) => {
      const slots = mergeSlots(work.session.slots, update);
      const previous = work.session.proposedLevel;
      const proposedLevel = proposed === undefined ? previous : previous === undefined ? proposed : moreSevere(proposed, previous);
      work.session = { ...work.session, slots, ...(proposedLevel === undefined ? {} : { proposedLevel }) };
      const severity = decideSeverity(slots, this.deps.matrixFor(config), proposedLevel);
      work.severity = severity;
      if (severity.reviewFlag) log.info("severity.review_flag", { severity_level: severity.level, matrix_version: severity.matrixVersion });
      const critical = decideEscalation(severity.level).escalate;
      const complete = isComplete(slots);
      if (complete && !critical) work.completeSlots = finalizeSlots(slots);
      span.set({ severity_level: severity.level, matrix_version: severity.matrixVersion, review_flag: severity.reviewFlag, critical });
      return { type: "utterance", critical, complete };
    });
  }

  /** Applies a machine event and its follow-ups, running effects in order. */
  private async apply(context: TenantContext, config: TenantConfig, work: Working, first: CallEvent, eventId: string, log: Logger): Promise<void> {
    const queue: { event: CallEvent; key: string }[] = [{ event: first, key: auditKey(eventId) }];
    let step = 0;
    while (queue.length > 0 && step < 10) {
      step += 1;
      const next = queue.shift();
      if (next === undefined) break;
      const from = work.session.fsm;
      let effects: readonly Effect[];
      try {
        const result = transition(from, next.event, this.deps.limits);
        work.session = { ...work.session, fsm: result.state };
        effects = result.effects;
      } catch (error) {
        if (!(error instanceof InvalidTransitionError)) throw error;
        log.warn("call.invalid_transition", { from_state: from.name, ...errorFields(error) });
        const recovery = recoverFromInvalidTransition(from);
        work.session = { ...work.session, fsm: recovery.state };
        effects = recovery.effects;
      }
      log.info("call.transition", { from_state: from.name, to_state: work.session.fsm.name });
      const followUp = await this.runEffects(context, config, work, effects, next.key, log);
      if (followUp !== undefined) queue.push({ event: followUp, key: `${next.key}.${String(step)}` });
    }
  }

  private async runEffects(
    context: TenantContext,
    config: TenantConfig,
    work: Working,
    effects: readonly Effect[],
    key: string,
    log: Logger,
  ): Promise<CallEvent | undefined> {
    let followUp: CallEvent | undefined;
    for (const effect of effects) {
      try {
        const produced = await this.runEffect(context, config, work, effect, key);
        if (produced !== undefined) followUp = produced;
      } catch (error) {
        // A failed audit write stops the step (design Error Handling); any other failure also stops it.
        log.error("call.effect_failed", { status: effect.kind, ...errorFields(error) });
        await this.failSafely(work, config, log);
        return undefined;
      }
    }
    return followUp;
  }

  private async runEffect(context: TenantContext, config: TenantConfig, work: Working, effect: Effect, key: string): Promise<CallEvent | undefined> {
    const { deps } = this;
    const session = work.session;
    switch (effect.kind) {
      case "audit": {
        const payload: Record<string, string | number | boolean> = { state: session.fsm.name };
        if (effect.event === "auth_fail") payload["attempt"] = session.fsm.authFailures;
        if (session.ticketReference !== undefined && effect.event === "report_finalized") payload["ticket_reference"] = session.ticketReference;
        await this.appendAudit(context, work, { callId: session.reportId, eventType: effect.event, eventKey: auditKey(key, effect.event), actor: session.employeeToken ?? "system", payload });
        return undefined;
      }
      case "say":
        await this.say(work, effect.prompt, config);
        return undefined;
      case "set_input_mode":
        await deps.telephony.send(session.callRef, { kind: "set_input_mode", mode: effect.mode });
        return undefined;
      case "lock_employee_id":
        if (session.lastEmployeeIdHash !== undefined) await deps.sessions.setFlag(context, `idlock:${session.lastEmployeeIdHash}`, deps.employeeLockSeconds);
        return undefined;
      case "finalize_report":
        return await this.finalize(context, config, work, key);
      case "queue_ticket_retry":
        // Durable retry with backoff and dead-lettering is T-042. The report is stored and audited already.
        return undefined;
      case "notify_responder":
        // A failed alert is logged; it does not turn a recorded report into a failed call.
        try {
          await deps.notifier.notifyResponder(context, {
            reportId: session.reportId,
            correlationId: session.correlationId,
            severityLevel: this.currentSeverity(work, config).level,
            reasonCode: session.fsm.name === "Completed" ? "ticket_failed" : "handoff_failed",
          });
        } catch (error) {
          deps.logger.error("notifier.failed", errorFields(error));
        }
        return undefined;
      case "start_handoff":
        return await this.startHandoff(context, config, work, key);
      case "restore_state":
        return undefined;
      case "end_call":
        if (!work.ended) {
          work.ended = true;
          await deps.telephony.send(session.callRef, { kind: "end" });
        }
        return undefined;
    }
  }

  /** Stores the report, audits the severity decision, then creates the ticket idempotently. */
  private async finalize(context: TenantContext, config: TenantConfig, work: Working, key: string): Promise<CallEvent | undefined> {
    const { deps } = this;
    const slots = finalizeSlots(work.session.slots);
    const severity = work.severity ?? decideSeverity(slots, deps.matrixFor(config), work.session.proposedLevel);
    work.severity = severity;
    const now = deps.clock.now();
    await deps.reports.saveReport(
      context,
      {
        reportId: work.session.reportId,
        callId: work.session.reportId,
        version: 1,
        slots,
        severityLevel: severity.level,
        matrixVersion: severity.matrixVersion,
        reviewFlag: severity.reviewFlag,
      },
      now,
    );
    await this.appendAudit(context, work, {
      callId: work.session.reportId,
      eventType: "severity_decided",
      eventKey: auditKey(key, "severity"),
      actor: work.session.employeeToken ?? "system",
      payload: { severity_level: severity.level, matrix_version: severity.matrixVersion, review_flag: severity.reviewFlag, rules_matched: severity.matchedRuleIds.length },
    });
    const delivered = await this.deliverTicket(context, work, key, severity, slots, false, deps.maxTicketAttempts);
    if (work.session.fsm.name !== "Finalizing") return undefined;
    return delivered ? { type: "finalized" } : { type: "ticket_failed", notifyResponder: notifyResponderOnTicketFailure(severity.level) };
  }

  /**
   * Sends the report as a ticket (contracts/schemas/ticket-webhook.schema.json) with an idempotency key per
   * call, and audits ticket_created. Returns false when every attempt failed. An escalated ticket may carry a
   * partial incident (OQ-35 option A, decision 0005 item 9).
   */
  private async deliverTicket(
    context: TenantContext,
    work: Working,
    key: string,
    severity: SeverityDecision,
    slots: IncidentSlots,
    escalated: boolean,
    attempts: number,
  ): Promise<boolean> {
    return await this.stage(work, "ticket", { escalated, severity_level: severity.level }, async (span) => {
      const delivered = await this.deliverTicketAttempts(context, work, key, severity, slots, escalated, attempts);
      span.set({ outcome: delivered ? "acked" : "not_acked" });
      if (!delivered) span.fail();
      this.metrics.ticket(context.tenantRef, delivered ? "acked" : "not_acked", escalated ? "escalation" : "call");
      return delivered;
    });
  }

  private async deliverTicketAttempts(
    context: TenantContext,
    work: Working,
    key: string,
    severity: SeverityDecision,
    slots: IncidentSlots,
    escalated: boolean,
    attempts: number,
  ): Promise<boolean> {
    const { deps } = this;
    const idempotencyKey = ticketIdempotencyKey(context.tenantId, work.session.callRef, 1);
    const incident: Record<string, unknown> = {};
    for (const field of ["location", "hazard_type", "people_involved", "immediate_risk", "corrective_action_taken", "regulatory_category"] as const) {
      if (slots[field] !== undefined) incident[field] = slots[field];
    }
    const payload = {
      schema_version: "1.0.0",
      idempotency_key: idempotencyKey,
      report_id: work.session.reportId,
      report_version: 1,
      correlation_id: work.session.correlationId,
      created_at: deps.clock.now().toISOString(),
      reporter_token: work.session.employeeToken ?? tokenFor("anonymous", work.session.callRef),
      severity: { level: severity.level, matrix_version: severity.matrixVersion, review_flag: severity.reviewFlag },
      escalated,
      incident,
    };
    // Stored before the first send (design Error Handling). A redelivered event finds the stored ticket.
    const ticket = await deps.tickets.begin(context, { reportId: work.session.reportId, idempotencyKey, payload, at: deps.clock.now() });
    if (ticket.status === "acked" && ticket.reference !== undefined) {
      work.session = { ...work.session, ticketReference: ticket.reference };
      return true;
    }
    // Already handed to the retry worker (or dead): do not send again from the call.
    if (ticket.status !== "pending") return false;
    let attempt = ticket.attempts;
    for (let tries = 0; tries < attempts; tries += 1) {
      attempt += 1;
      const sent = await sendTicket(deps, context, ticket.payload, idempotencyKey);
      const at = deps.clock.now();
      if (sent.outcome === "acked") {
        // Audit before the ledger says acked (T-062, F-01): an acked ticket always has its ticket_created record.
        try {
          await this.appendAudit(context, work, {
            callId: work.session.reportId,
            eventType: "ticket_created",
            eventKey: auditKey(key, "ticket"),
            actor: "system",
            payload: { ticket_reference: sent.reference, attempt, escalated },
          });
        } catch (error) {
          // Delivered but not audited: hand the ticket to the retry worker, which sends it again with the same
          // idempotency key (the receiver returns the same ticket) and then writes the record.
          const next = afterFailedAttempt(attempt);
          await deps.tickets.recordAttempt(context, { idempotencyKey, attempt, outcome: "error", at, nextAttemptAt: new Date(at.getTime() + (next.kind === "retry" ? next.afterSeconds : 30) * 1000) });
          throw error;
        }
        await deps.tickets.recordAttempt(context, { idempotencyKey, attempt, outcome: "acked", at, reference: sent.reference });
        const age = ticketAgeSeconds(ticket.payload, at);
        if (age !== undefined) this.metrics.ticketAcked(context.tenantRef, age);
        work.session = { ...work.session, ticketReference: sent.reference };
        return true;
      }
      const next = afterFailedAttempt(attempt);
      await deps.tickets.recordAttempt(context, {
        idempotencyKey,
        attempt,
        outcome: sent.outcome,
        at,
        ...(next.kind === "retry" ? { nextAttemptAt: new Date(at.getTime() + next.afterSeconds * 1000) } : {}),
      });
      if (next.kind === "dead") return false;
    }
    // The retry worker (ticket-retry.ts) takes it from here with backoff (T-042; M1 finding F-3).
    return false;
  }

  /** Handoff start (D-01, T-040): store the partial report, alert the responder, end the relay session with IDs-only handoff data. */
  private async startHandoff(context: TenantContext, config: TenantConfig, work: Working, key: string): Promise<CallEvent> {
    return await this.stage(work, "handoff", { reason_code: "critical_incident" }, async (span) => {
      const event = await this.startHandoffSteps(context, config, work, key);
      span.set({ outcome: event.type, severity_level: this.currentSeverity(work, config).level });
      if (event.type === "handoff_failed") span.fail();
      return event;
    });
  }

  private async startHandoffSteps(context: TenantContext, config: TenantConfig, work: Working, key: string): Promise<CallEvent> {
    const { deps } = this;
    const severity = this.currentSeverity(work, config);
    try {
      await deps.reports.saveReport(
        context,
        {
          reportId: work.session.reportId,
          callId: work.session.reportId,
          version: 1,
          slots: work.session.slots,
          severityLevel: severity.level,
          matrixVersion: severity.matrixVersion,
          reviewFlag: severity.reviewFlag,
        },
        deps.clock.now(),
      );
      // The responder record is stored before the dial (T-041). If it cannot be, the dial still goes ahead:
      // reaching a person matters more than the dashboard entry.
      try {
        await deps.notifier.notifyResponder(context, {
          reportId: work.session.reportId,
          correlationId: work.session.correlationId,
          severityLevel: severity.level,
          reasonCode: "critical_incident",
        });
      } catch (error) {
        deps.logger.error("handoff.notify_failed", errorFields(error));
      }
      const handoffData = JSON.stringify({
        schema_version: "1.0.0",
        reason_code: "critical_incident",
        report_id: work.session.reportId,
        correlation_id: work.session.correlationId,
        severity_level: severity.level,
      });
      work.ended = true;
      await deps.telephony.send(work.session.callRef, { kind: "end", handoffData });
    } catch {
      work.ended = false;
      return { type: "handoff_failed", canContinue: false };
    }
    // The responder dial is under way (handoff.ts). The escalated ticket (OQ-35 option A) gets one attempt
    // here, so a slow ticket system does not hold the dial; durable retry is T-042.
    const delivered = await this.deliverTicket(context, work, `${key}.escalation`, severity, work.session.slots, true, 1).catch(() => false);
    if (!delivered) {
      await this.appendAudit(context, work, { callId: work.session.reportId, eventType: "ticket_failed", eventKey: auditKey(key, "escalation_ticket"), actor: "system", payload: { escalated: true } }).catch(
        (error: unknown) => {
          this.deps.logger.error("ticket.escalation_audit_failed", errorFields(error));
        },
      );
    }
    return { type: "handoff_started" };
  }

  /** Severity from the rules for the slots so far, with the stored model proposal for the review flag. */
  private currentSeverity(work: Working, config: TenantConfig): SeverityDecision {
    return work.severity ?? decideSeverity(work.session.slots, this.deps.matrixFor(config), work.session.proposedLevel);
  }

  private async say(work: Working, prompt: Parameters<typeof promptText>[0], config: TenantConfig): Promise<void> {
    const slots = work.session.slots;
    const completeSlots = work.completeSlots ?? (isComplete(slots) ? finalizeSlots(slots) : undefined);
    const text = promptText(prompt, {
      consentText: config.consent_text,
      missing: missingSlots(slots),
      slots,
      inputMode: work.session.fsm.inputMode,
      ...(completeSlots === undefined ? {} : { completeSlots }),
      ...(work.session.ticketReference === undefined ? {} : { ticketReference: work.session.ticketReference }),
    });
    await this.deps.telephony.send(work.session.callRef, { kind: "say", text });
    if (work.turnStartedMs !== undefined) {
      this.metrics.turn(this.tenantRefOf(work), (this.monotonicMs() - work.turnStartedMs) / 1000);
      delete work.turnStartedMs;
    }
  }

  /** The tenant token for metric labels: the session store keeps the tenant context out of Working, so it is carried here. */
  private tenantRefOf(work: Working): string {
    return work.tenantRef ?? "other";
  }

  /** Last resort after a failed effect: mark the call Failed, tell the caller, end it. Best effort, no audit. */
  private async failSafely(work: Working, config: TenantConfig, log: Logger): Promise<void> {
    work.session = { ...work.session, fsm: { ...work.session.fsm, name: "Failed" } };
    try {
      await this.say(work, "safe_error", config);
      if (!work.ended) {
        work.ended = true;
        await this.deps.telephony.send(work.session.callRef, { kind: "end" });
      }
    } catch (error) {
      log.error("call.fail_safely_failed", errorFields(error));
    }
  }
}
