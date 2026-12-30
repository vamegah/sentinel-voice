// Ticket retry worker (T-042; requirements 4.4 FR-09; design Error Handling "Ticket delivery"; M1 finding F-3).
// A call makes one delivery attempt. A ticket that failed is stored as retrying with its next attempt time
// (src/domain/ticket-retry.ts); this worker claims due tickets per tenant, under that tenant's context and
// row-level security, and sends the stored body again with the same idempotency key, so a retry after a
// lost acknowledgement still gives one ticket. After the last attempt the ticket is dead: audited as
// ticket_failed (final) and, for S1 or S2, the responder is alerted (one notice per report and reason).
import { notifyResponderOnTicketFailure } from "../domain/escalation.js";
import type { SeverityLevel } from "../domain/severity.js";
import { afterFailedAttempt } from "../domain/ticket-retry.js";
import { errorFields, type Logger } from "../observability/log.js";
import { ticketAgeSeconds, type CallMetrics } from "../observability/metrics.js";
import { CallTracing } from "../observability/trace.js";
import type { ClockPort } from "../ports/clock.js";
import type { IdempotencyPort } from "../ports/idempotency.js";
import type { AuditPort, LedgerTicket, NotifierPort, TicketLedgerPort, TicketPort } from "../ports/services.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import { withCorrelationId, type TenantContext } from "../tenancy/context.js";
import { sendTicket } from "./call-orchestrator.js";

export interface TicketRetryDependencies {
  /** Every tenant, from the database (list_tenants, migration 0003). */
  readonly tenants: () => Promise<readonly ResolvedTenant[]>;
  readonly tickets: TicketLedgerPort;
  readonly ticketing: TicketPort;
  readonly idempotency: IdempotencyPort;
  readonly audit: AuditPort;
  readonly notifier: NotifierPort;
  readonly clock: ClockPort;
  readonly logger: Logger;
  /** Tickets claimed per tenant per run. */
  readonly batchSize?: number;
  /** How long a claimed ticket stays with this worker before another may take it. */
  readonly leaseSeconds?: number;
  /** Retry outcome counter (T-054). */
  readonly metrics?: CallMetrics;
  /** One span per retry attempt (T-053, decision 0018); the global tracer when absent. */
  readonly tracing?: CallTracing;
}

export interface RetryRunResult {
  readonly acked: number;
  readonly retrying: number;
  readonly dead: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const severityLevels: readonly string[] = ["S1", "S2", "S3", "S4"];

export class TicketRetryWorker {
  private readonly tracing: CallTracing;

  constructor(private readonly deps: TicketRetryDependencies) {
    this.tracing = deps.tracing ?? new CallTracing();
  }

  /** One pass over every tenant's due tickets. Never throws; failures are logged and counted as retrying. */
  async runOnce(): Promise<RetryRunResult> {
    const totals = { acked: 0, retrying: 0, dead: 0 };
    let tenants: readonly ResolvedTenant[];
    try {
      tenants = await this.deps.tenants();
    } catch (error) {
      this.deps.logger.error("ticket_retry.tenants_failed", errorFields(error));
      return totals;
    }
    for (const tenant of tenants) {
      let due: readonly LedgerTicket[];
      try {
        due = await this.deps.tickets.claimDue(tenant.context, this.deps.clock.now(), this.deps.batchSize ?? 20, this.deps.leaseSeconds ?? 120);
      } catch (error) {
        this.deps.logger.error("ticket_retry.claim_failed", { tenant_ref: tenant.context.tenantRef, ...errorFields(error) });
        continue;
      }
      for (const ticket of due) {
        const outcome = await this.tracing.inSpan(
          "ticket_retry",
          this.tracing.ticketContext(ticket.idempotencyKey),
          { tenant_ref: tenant.context.tenantRef, attempt: ticket.attempts + 1 },
          async (span) => {
            const result = await this.retry(tenant, ticket);
            span.set({ outcome: result });
            if (result !== "acked") span.fail();
            return result;
          },
        );
        totals[outcome] += 1;
        this.deps.metrics?.ticketRetry(tenant.context.tenantRef, outcome);
      }
    }
    return totals;
  }

  private async retry(tenant: ResolvedTenant, ticket: LedgerTicket): Promise<keyof RetryRunResult> {
    const correlationId = ticket.payload["correlation_id"];
    const context: TenantContext = typeof correlationId === "string" && uuidPattern.test(correlationId) ? withCorrelationId(tenant.context, correlationId) : tenant.context;
    const log = this.deps.logger.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef, dependency: "ticketing" } });
    const attempt = ticket.attempts + 1;
    const keyPart = ticket.idempotencyKey.slice(0, 24);
    try {
      const sent = await sendTicket(this.deps, context, ticket.payload, ticket.idempotencyKey);
      const at = this.deps.clock.now();
      // Audit (and for a dead ticket, the responder alert) before the ledger records the outcome (T-062, F-02 and
      // F-03). If either fails, the ticket stays retrying under its claim lease, so a later run sends it again with
      // the same idempotency key and repeats the steps; the audit keys and the notice are idempotent.
      if (sent.outcome === "acked") {
        await this.deps.audit.append(context, {
          callId: ticket.reportId,
          eventType: "ticket_created",
          eventKey: `retry.${keyPart}.${String(attempt)}`,
          actor: "system",
          payload: { ticket_reference: sent.reference, attempt, retried: true },
        });
        await this.deps.tickets.recordAttempt(context, { idempotencyKey: ticket.idempotencyKey, attempt, outcome: "acked", at, reference: sent.reference });
        const age = ticketAgeSeconds(ticket.payload, at);
        if (age !== undefined) this.deps.metrics?.ticketAcked(context.tenantRef, age);
        log.info("ticket_retry.acked", { attempt });
        return "acked";
      }
      const next = afterFailedAttempt(attempt);
      if (next.kind === "retry") {
        await this.deps.tickets.recordAttempt(context, {
          idempotencyKey: ticket.idempotencyKey,
          attempt,
          outcome: sent.outcome,
          at,
          nextAttemptAt: new Date(at.getTime() + next.afterSeconds * 1000),
        });
        log.warn("ticket_retry.failed", { attempt, status: sent.outcome });
        return "retrying";
      }
      await this.deps.audit.append(context, {
        callId: ticket.reportId,
        eventType: "ticket_failed",
        eventKey: `dead.${keyPart}`,
        actor: "system",
        payload: { attempt, final: true },
      });
      const level = (ticket.payload["severity"] as { level?: unknown } | undefined)?.level;
      if (typeof level === "string" && severityLevels.includes(level) && notifyResponderOnTicketFailure(level as SeverityLevel)) {
        await this.deps.notifier.notifyResponder(context, { reportId: ticket.reportId, correlationId: context.correlationId, severityLevel: level as SeverityLevel, reasonCode: "ticket_failed" });
      }
      await this.deps.tickets.recordAttempt(context, { idempotencyKey: ticket.idempotencyKey, attempt, outcome: sent.outcome, at });
      log.error("ticket_retry.dead", { attempt });
      return "dead";
    } catch (error) {
      // The claim lease expires and a later run tries again.
      log.error("ticket_retry.error", { attempt, ...errorFields(error) });
      return "retrying";
    }
  }
}

/** Runs the worker every intervalMs without overlapping runs. Returns a stop function. */
export function startTicketRetryLoop(worker: TicketRetryWorker, intervalMs: number): () => Promise<void> {
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running !== undefined) return;
    running = worker.runOnce().finally(() => {
      running = undefined;
    });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
