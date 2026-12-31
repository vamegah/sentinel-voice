// Call admission, abuse controls v1 (T-037; requirements 6; D-03, D-14; threat model TH-03, TH-14).
// Decided when Twilio asks for TwiML for an incoming call, after its signature is verified and before any
// Conversation Relay session or call session exists. Checks, in order:
//   1. tenant blocklist of caller numbers (hashes only),
//   2. calls per caller number per hour (D-03 default 5): counted for every verified attempt, so a caller
//      cannot reset the window by being rejected,
//   3. concurrent calls per tenant (D-14 default 3): a slot in the shared session store, given back when the
//      Conversation Relay session ends, and expiring after the call cap plus a margin if that is never reported,
//   4. answered calls per tenant per hour (threat-model F-04, default 60): counted only once a call holds a
//      concurrency slot, so a flood of calls refused at capacity (not answered, not billed) cannot use it up.
//      Over the limit, the slot is given back and the call rejected.
// The duration cap is T-032 (src/ingress/call-timer.ts). A rejected call gets <Reject reason="busy"/>, which
// Twilio does not answer or bill (https://www.twilio.com/docs/voice/twiml/reject, read 2026-12-26).
// Before these, the residency guard (T-046, src/tenancy/region.ts) rejects a call whose processing or LLM
// region is outside the tenant's region unless the tenant opted in (reason residency_blocked).
// Rejections are audited as call_rejected with a reason code only: once per caller hash and reason per clock
// hour, at most 120 per tenant per hour (threat-model F-05); every rejection is logged and counted. Caller numbers are
// hashed with the tenant ID before any use and are never logged or stored in clear.
// Caller ID can be spoofed (TH-03), so the per-caller limit is backed by the per-tenant concurrency cap.
// Withheld numbers ("anonymous" and similar) share one bucket per tenant.
import { createHash } from "node:crypto";
import { errorFields, type Logger } from "../observability/log.js";
import type { CallMetrics } from "../observability/metrics.js";
import type { ClockPort } from "../ports/clock.js";
import type { AuditPort } from "../ports/services.js";
import type { SessionStorePort } from "../ports/session-store.js";
import type { Region, TenantConfig } from "../tenancy/config.js";
import type { TenantContext } from "../tenancy/context.js";
import { decideCallResidency } from "../tenancy/region.js";

export type RejectReason = "residency_blocked" | "caller_blocked" | "caller_rate_limited" | "tenant_at_capacity" | "tenant_rate_limited";
export type AdmissionResult = { readonly admitted: true } | { readonly admitted: false; readonly reason: RejectReason };

export interface AdmissionLimits {
  /** Calls per caller number per hour (SENTINEL_CALLER_CALLS_PER_HOUR). */
  readonly callerCallsPerHour: number;
  /** Concurrent calls per tenant (SENTINEL_MAX_CONCURRENT_CALLS). */
  readonly maxConcurrentCalls: number;
  /** Per-call cap in seconds (SENTINEL_MAX_CALL_SECONDS); a concurrency slot lasts this long plus a margin. */
  readonly maxCallSeconds: number;
  /** Answered calls per tenant per hour (SENTINEL_TENANT_CALLS_PER_HOUR, F-04). Defaults to DEFAULT_TENANT_CALLS_PER_HOUR. */
  readonly tenantCallsPerHour?: number;
}

/** Threat-model F-04 default, approved by the owner 2026-12-29: high enough not to block judges. */
export const DEFAULT_TENANT_CALLS_PER_HOUR = 60;

/** Margin past the call cap before an unreleased concurrency slot expires (hang-up and callback delays). */
export const SLOT_MARGIN_SECONDS = 120;
const HOUR_SECONDS = 3600;
const CONCURRENCY_KEY = "concurrent_calls";
const TENANT_CALLS_KEY = "tenant_calls";
/** Threat-model F-05 limit, approved by the owner 2026-12-29: call_rejected records per tenant per hour. */
export const REJECTION_AUDITS_PER_TENANT_HOUR = 120;
const REJECTION_AUDITS_KEY = "rejection_audits";

/** SHA-256 of a caller number for one tenant: the blocklist entry and the rate-limit key. */
export function callerHash(tenantId: string, from: string): string {
  return createHash("sha256").update(`caller:${tenantId}:${from.trim().toLowerCase()}`).digest("hex");
}

/** Holder ID for a call's concurrency slot. Not the call SID itself, which is kept out of stored keys. */
function slotHolder(callSid: string): string {
  return `call_${createHash("sha256").update(`slot:${callSid}`).digest("hex").slice(0, 40)}`;
}

export interface AdmissionDependencies {
  readonly sessions: SessionStorePort;
  readonly audit: AuditPort;
  readonly logger: Logger;
  /** For the clock hour in a rejection record's key (F-05). */
  readonly clock: ClockPort;
  readonly limits: AdmissionLimits;
  /**
   * Region this deployment runs in (SENTINEL_DEPLOYMENT_REGION, T-046). When given, a call whose data flows
   * would leave the tenant's region without its opt-in is rejected first, before any counter changes.
   */
  readonly deploymentRegion?: Region;
  /** Rejection counter (T-054). */
  readonly metrics?: CallMetrics;
}

export class AdmissionControl {
  constructor(private readonly deps: AdmissionDependencies) {
    const { callerCallsPerHour, maxConcurrentCalls, maxCallSeconds } = deps.limits;
    const tenantCallsPerHour = deps.limits.tenantCallsPerHour ?? DEFAULT_TENANT_CALLS_PER_HOUR;
    for (const [name, value] of Object.entries({ callerCallsPerHour, maxConcurrentCalls, maxCallSeconds, tenantCallsPerHour })) {
      if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive whole number`);
    }
  }

  /** Decides whether to answer a verified incoming call. On admission the call holds a concurrency slot. */
  async admit(context: TenantContext, config: TenantConfig, call: { readonly callSid: string; readonly from: string }): Promise<AdmissionResult> {
    const { sessions, limits } = this.deps;
    const caller = callerHash(context.tenantId, call.from);
    let result: AdmissionResult = { admitted: true };
    const residency = this.deps.deploymentRegion === undefined ? { allowed: true as const } : decideCallResidency(config, this.deps.deploymentRegion);
    if (!residency.allowed) {
      result = { admitted: false, reason: "residency_blocked" };
    } else if (config.blocked_caller_hashes.includes(caller)) {
      result = { admitted: false, reason: "caller_blocked" };
    } else {
      const count = await sessions.incrementCounter(context, `caller.${caller}`, HOUR_SECONDS);
      if (count > limits.callerCallsPerHour) {
        result = { admitted: false, reason: "caller_rate_limited" };
      } else if (!(await sessions.acquireSlot(context, CONCURRENCY_KEY, slotHolder(call.callSid), limits.maxConcurrentCalls, limits.maxCallSeconds + SLOT_MARGIN_SECONDS))) {
        result = { admitted: false, reason: "tenant_at_capacity" };
      } else if ((await sessions.incrementCounter(context, TENANT_CALLS_KEY, HOUR_SECONDS)) > (limits.tenantCallsPerHour ?? DEFAULT_TENANT_CALLS_PER_HOUR)) {
        await this.release(context, call.callSid);
        result = { admitted: false, reason: "tenant_rate_limited" };
      }
    }
    if (!result.admitted) {
      this.deps.metrics?.callRejected(context.tenantRef, result.reason);
      await this.auditRejection(context, caller, result.reason);
    }
    return result;
  }

  /** Gives back the call's concurrency slot when its Conversation Relay session ends. Never throws. */
  async release(context: TenantContext, callSid: string): Promise<void> {
    try {
      await this.deps.sessions.releaseSlot(context, CONCURRENCY_KEY, slotHolder(callSid));
    } catch (error) {
      this.deps.logger.warn("abuse.slot_release_failed", { tenant_ref: context.tenantRef, ...errorFields(error) });
    }
  }

  /**
   * Threat-model F-05 (owner approved 2026-12-29): at most one call_rejected record per caller hash and reason
   * per clock hour, and at most REJECTION_AUDITS_PER_TENANT_HOUR per tenant per hour; the record that reaches
   * the tenant limit carries audit_cap_reached. Every rejection is still logged and counted in metrics. If the
   * counters cannot be read, the record is written anyway.
   */
  private async auditRejection(context: TenantContext, caller: string, reason: RejectReason): Promise<void> {
    const log = this.deps.logger.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef } });
    log.warn("abuse.call_rejected", { reason_code: reason });
    const hour = Math.floor(this.deps.clock.now().getTime() / 1000 / HOUR_SECONDS);
    let capReached = false;
    try {
      const forCaller = await this.deps.sessions.incrementCounter(context, `rej.${caller.slice(0, 40)}.${reason}`, HOUR_SECONDS);
      if (forCaller > 1) return;
      const forTenant = await this.deps.sessions.incrementCounter(context, REJECTION_AUDITS_KEY, HOUR_SECONDS);
      if (forTenant > REJECTION_AUDITS_PER_TENANT_HOUR) {
        log.warn("abuse.rejection_audit_suppressed", { reason_code: reason });
        return;
      }
      capReached = forTenant === REJECTION_AUDITS_PER_TENANT_HOUR;
    } catch (error) {
      log.warn("abuse.rejection_counter_failed", errorFields(error));
    }
    try {
      await this.deps.audit.append(context, {
        eventType: "call_rejected",
        // Same caller, reason and hour, same key: a Twilio retry or a repeat is recorded once.
        eventKey: `rej.${createHash("sha256").update(`rejected:${caller}:${reason}:${String(hour)}`).digest("hex").slice(0, 40)}`,
        actor: "system",
        payload: { reason_code: reason, ...(capReached ? { audit_cap_reached: true } : {}) },
      });
    } catch (error) {
      // The call is still rejected; a failed audit write is logged, never turned into an admission.
      log.error("abuse.audit_failed", errorFields(error));
    }
  }
}

/** TwiML for a rejected call: not answered and not billed by Twilio. */
export const REJECT_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>';
