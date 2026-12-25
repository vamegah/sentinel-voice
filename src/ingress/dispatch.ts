// Hands normalized events to the orchestrator (T-031). Every event runs under the tenant resolved for its
// request (from an Account SID whose request signature was checked with that tenant's auth token, INT-03,
// INT-09), with the call's stable correlation ID. Events of one call run in order on this instance.
import { errorFields, type Logger } from "../observability/log.js";
import type { HandleOutcome } from "../orchestrator/call-orchestrator.js";
import type { InboundCallEvent } from "../ports/telephony.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import type { TenantConfig } from "../tenancy/config.js";
import { withCorrelationId, type TenantContext } from "../tenancy/context.js";
import { CallQueue } from "./call-queue.js";
import { correlationIdFor } from "./relay-events.js";

export interface EventHandler {
  handle(context: TenantContext, config: TenantConfig, callSid: string, inbound: InboundCallEvent): Promise<HandleOutcome>;
}

export class CallEventDispatcher {
  private readonly queue = new CallQueue();

  constructor(
    private readonly orchestrator: EventHandler,
    private readonly logger: Logger,
  ) {}

  /** Handles the event after earlier events of the same call. Never rejects; a failure is logged and gives undefined. */
  dispatch(tenant: ResolvedTenant, callSid: string, event: InboundCallEvent): Promise<HandleOutcome | undefined> {
    const context = this.contextFor(tenant, callSid);
    const log = this.logger.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef } });
    return this.queue.run(this.key(tenant, callSid), async () => {
      try {
        const outcome = await this.orchestrator.handle(context, tenant.config, callSid, event);
        log.debug("ingress.event_handled", { status: outcome.status, reason_code: event.kind });
        return outcome;
      } catch (error) {
        log.error("ingress.event_failed", { reason_code: event.kind, ...errorFields(error) });
        return undefined;
      }
    });
  }

  /**
   * Runs a task in the call's queue, after its earlier events, with the call's tenant context, and returns its
   * result (for example the handoff TwiML, which must see the session the escalation wrote). Rejects if the task does.
   */
  run<T>(tenant: ResolvedTenant, callSid: string, task: (context: TenantContext) => Promise<T>): Promise<T> {
    const context = this.contextFor(tenant, callSid);
    return this.queue.run(this.key(tenant, callSid), () => task(context));
  }

  /** The tenant context used for a call's events (stable correlation ID per call). */
  contextFor(tenant: ResolvedTenant, callSid: string): TenantContext {
    return withCorrelationId(tenant.context, correlationIdFor(tenant.context.tenantId, callSid));
  }

  /**
   * Runs a task after the call's queued events, for example releasing the call when its socket closes.
   * Never rejects: a failure is logged.
   */
  after(tenant: ResolvedTenant, callSid: string, task: () => void | Promise<void>): Promise<void> {
    return this.queue.run(this.key(tenant, callSid), async () => {
      try {
        await task();
      } catch (error) {
        this.logger.error("ingress.call_task_failed", { tenant_ref: tenant.context.tenantRef, ...errorFields(error) });
      }
    });
  }

  private key(tenant: ResolvedTenant, callSid: string): string {
    return `${tenant.context.tenantId}:${callSid}`;
  }
}
