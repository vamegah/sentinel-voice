// Prometheus metrics for the voice service (T-054; requirements 4.6 and 6; design Observability; D-11; decision 0019).
// Rules enforced here, not left to callers:
// - Metric names are a fixed list, written in Prometheus form so ops/alerts.yml can use them as they are. The
//   exporter turns dots into underscores, adds no unit suffix and appends "_total" to monotonic counters, so the
//   names below already end in "_total" or carry their unit (INT-45).
// - Labels are a fixed set, and every label value comes from a closed list of codes. No phone number, call ID,
//   employee ID or free text can become a label; an unknown value becomes "other".
// - The scrape endpoint listens on 127.0.0.1 only, and only when SENTINEL_METRICS_PORT is set.
// The metrics API has no proxy for a provider registered later, so startMetricsExport must run before the
// service creates its CallMetrics (src/server/main.ts does this).
import { metrics, type Counter, type Histogram, type Meter } from "@opentelemetry/api";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { MeterProvider } from "@opentelemetry/sdk-metrics";

export const METER_NAME = "sentinelvoice";

/** Metric names as they appear in Prometheus (see ops/alerts.yml). */
export const metricNames = {
  turnLatency: "sv_turn_latency_seconds",
  tickets: "sv_tickets_total",
  ticketRetries: "sv_ticket_retries_total",
  auditWriteFailures: "sv_audit_write_failures_total",
  activeCalls: "sv_active_calls",
  callsRejected: "sv_calls_rejected_total",
  authFailures: "sv_auth_failures_total",
  ticketAckDelay: "sv_ticket_ack_delay_seconds",
  spendAlerts: "sv_spend_alerts_total",
  spendCallbackRejected: "sv_spend_callback_rejected_total",
} as const;

/** Prometheus series a histogram produces (exporter: _bucket with le, _count, _sum). */
export const histogramSeries = (name: string): string[] => [`${name}_bucket`, `${name}_count`, `${name}_sum`];

/** Every series name the service can expose, for checking the alert rules against. */
export function exposedSeriesNames(): string[] {
  const { turnLatency, ticketAckDelay, ...others } = metricNames;
  return [...histogramSeries(turnLatency), ...histogramSeries(ticketAckDelay), ...Object.values(others)];
}

/** Turn latency bucket bounds in seconds, around the 1.2 s p95 target (D-11 SLO-1). */
export const TURN_LATENCY_BUCKETS = [0.1, 0.25, 0.5, 0.75, 1, 1.2, 1.5, 2, 3, 5, 10];

/** Ticket acknowledgement delay bucket bounds in seconds; 300 is the D-11 SLO-2 limit (acked within 5 minutes). */
export const TICKET_ACK_DELAY_BUCKETS = [1, 5, 30, 60, 120, 300, 600, 1800, 3600, 7200];

const ticketOutcomes = ["acked", "not_acked"] as const;
const ticketPaths = ["call", "escalation"] as const;
const retryOutcomes = ["acked", "retrying", "dead"] as const;
const rejectReasons = ["residency_blocked", "caller_blocked", "caller_rate_limited", "tenant_at_capacity", "tenant_rate_limited", "admission_error"] as const;
const authReasons = ["not_matched", "unrecognized", "locked", "tenant_throttled"] as const;
const spendTriggers = ["count", "usage", "price"] as const;
export const spendCallbackReasons = ["missing_signature", "bad_signature", "unconfirmed", "confirm_limited", "region_unsupported"] as const;

/** The value if it is one of the allowed codes, else "other". Tokens are checked by shape. */
function code<T extends string>(allowed: readonly T[], value: string): T | "other" {
  return (allowed as readonly string[]).includes(value) ? (value as T) : "other";
}
const tenantLabel = (tenantRef: string): string => (/^tok_[A-Za-z0-9]{16,64}$/.test(tenantRef) ? tenantRef : "other");

/** Seconds from the ticket's stored created_at (set when the ticket was stored) to `at`; undefined if missing or invalid. */
export function ticketAgeSeconds(payload: Readonly<Record<string, unknown>>, at: Date): number | undefined {
  const created = payload["created_at"];
  if (typeof created !== "string") return undefined;
  const ms = Date.parse(created);
  return Number.isNaN(ms) ? undefined : Math.max(0, (at.getTime() - ms) / 1000);
}

/** Records the service's metrics. Uses the given meter, or the global one at construction (a no-op until export starts). */
export class CallMetrics {
  private readonly turnLatency: Histogram;
  private readonly tickets: Counter;
  private readonly ticketRetries: Counter;
  private readonly auditFailures: Counter;
  private readonly rejected: Counter;
  private readonly authFailures: Counter;
  private readonly ticketAckDelay: Histogram;
  private readonly spendAlerts: Counter;
  private readonly spendCallbackRejections: Counter;

  constructor(private readonly meter: Meter = metrics.getMeter(METER_NAME)) {
    this.turnLatency = meter.createHistogram(metricNames.turnLatency, {
      description: "Server time from the final caller transcript to the first response text sent to Conversation Relay (D-11 SLO-1)",
      unit: "s",
      advice: { explicitBucketBoundaries: TURN_LATENCY_BUCKETS },
    });
    this.tickets = meter.createCounter(metricNames.tickets, { description: "Ticket deliveries attempted during a call, by outcome" });
    this.ticketRetries = meter.createCounter(metricNames.ticketRetries, { description: "Ticket retries by the retry worker, by outcome" });
    this.auditFailures = meter.createCounter(metricNames.auditWriteFailures, { description: "Audit writes that failed" });
    this.rejected = meter.createCounter(metricNames.callsRejected, { description: "Calls rejected before answering, by reason" });
    this.authFailures = meter.createCounter(metricNames.authFailures, { description: "Failed employee ID checks, by reason" });
    this.ticketAckDelay = meter.createHistogram(metricNames.ticketAckDelay, {
      description: "Time from storing a ticket to its acknowledgement, during the call or by the retry worker (D-11 SLO-2)",
      unit: "s",
      advice: { explicitBucketBoundaries: TICKET_ACK_DELAY_BUCKETS },
    });
    this.spendAlerts = meter.createCounter(metricNames.spendAlerts, { description: "Twilio usage trigger firings received, by the field that fired (T-071)" });
    this.spendCallbackRejections = meter.createCounter(metricNames.spendCallbackRejected, { description: "Spend alarm callbacks not accepted as signed, by reason (F-09)" });
  }

  /** Counts one Twilio usage trigger firing (T-071), once per firing; trigger_by is count, usage or price. */
  spendAlert(tenantRef: string, triggerBy: string): void {
    this.spendAlerts.add(1, { tenant_ref: tenantLabel(tenantRef), reason_code: code(spendTriggers, triggerBy) });
  }

  /** Counts one spend alarm callback not accepted as signed (F-09). The tenant is "other" when not yet known. */
  spendCallbackRejected(tenantRef: string | undefined, reason: (typeof spendCallbackReasons)[number]): void {
    this.spendCallbackRejections.add(1, { tenant_ref: tenantRef === undefined ? "other" : tenantLabel(tenantRef), reason_code: code(spendCallbackReasons, reason) });
  }
  /** Records one acknowledged ticket, once per ticket, with the seconds since it was stored. */
  ticketAcked(tenantRef: string, seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.ticketAckDelay.record(seconds, { tenant_ref: tenantLabel(tenantRef) });
  }

  turn(tenantRef: string, seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.turnLatency.record(seconds, { tenant_ref: tenantLabel(tenantRef) });
  }

  ticket(tenantRef: string, outcome: (typeof ticketOutcomes)[number], path: (typeof ticketPaths)[number]): void {
    this.tickets.add(1, { tenant_ref: tenantLabel(tenantRef), outcome: code(ticketOutcomes, outcome), path: code(ticketPaths, path) });
  }

  ticketRetry(tenantRef: string, outcome: (typeof retryOutcomes)[number]): void {
    this.ticketRetries.add(1, { tenant_ref: tenantLabel(tenantRef), outcome: code(retryOutcomes, outcome) });
  }

  auditWriteFailed(tenantRef: string): void {
    this.auditFailures.add(1, { tenant_ref: tenantLabel(tenantRef) });
  }

  callRejected(tenantRef: string, reason: string): void {
    this.rejected.add(1, { tenant_ref: tenantLabel(tenantRef), reason_code: code(rejectReasons, reason) });
  }

  authFailed(tenantRef: string, reason: (typeof authReasons)[number]): void {
    this.authFailures.add(1, { tenant_ref: tenantLabel(tenantRef), reason_code: code(authReasons, reason) });
  }

  /** Reports the number of calls with an open Conversation Relay session in this process. */
  observeActiveCalls(count: () => number): void {
    this.meter.createObservableGauge(metricNames.activeCalls, { description: "Calls with an open Conversation Relay session in this process" }).addCallback((result) => {
      result.observe(count());
    });
  }
}

/** Parses SENTINEL_METRICS_PORT: undefined when unset or empty, a port number, or a RangeError. */
export function metricsPort(environment: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = environment["SENTINEL_METRICS_PORT"]?.trim() ?? "";
  if (raw === "") return undefined;
  const port = Number(raw);
  if (!/^[0-9]{1,5}$/.test(raw) || port < 1 || port > 65535) throw new RangeError("SENTINEL_METRICS_PORT must be a port number from 1 to 65535");
  return port;
}

/**
 * Starts the Prometheus scrape endpoint on 127.0.0.1:<SENTINEL_METRICS_PORT>/metrics and registers the meter
 * provider globally. Returns the provider (for shutdown) once the server listens, or undefined when the port is not set.
 */
export async function startMetricsExport(environment: Readonly<Record<string, string | undefined>>): Promise<MeterProvider | undefined> {
  const port = metricsPort(environment);
  if (port === undefined) return undefined;
  const exporter = new PrometheusExporter({ host: "127.0.0.1", port, endpoint: "/metrics", preventServerStart: true, withoutTargetInfo: true });
  await exporter.startServer();
  const provider = new MeterProvider({ readers: [exporter] });
  metrics.setGlobalMeterProvider(provider);
  return provider;
}
