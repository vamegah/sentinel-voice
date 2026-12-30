// OpenTelemetry spans for the call lifecycle (T-053; requirements 4.6; design Observability; decision 0018).
// Rules enforced here, not left to callers:
// - Span names are a fixed list, one per lifecycle stage.
// - Only allowlisted attribute names are written, under the "sv." prefix; any other name is dropped.
// - String values pass the logger's redaction (emails, phone numbers, 4-digit IDs) and anything that looks like
//   prose becomes "[text]", so caller words cannot reach a span even through an allowed attribute.
// - Errors are recorded as span status ERROR plus an error code and class name; exception messages and stacks
//   are never recorded.
// - All spans of one call share one trace ID, derived from the call's opaque reference, so a call that moves to
//   another instance (reconnect, D-16) stays in one trace. The derived parent is not itself exported.
// - Outside calls: every retry of one stored ticket shares a trace derived from its idempotency key, and each
//   admin API request is its own trace.
// Parents are passed explicitly, so no async context manager is needed.
import { createHash } from "node:crypto";
import { ROOT_CONTEXT, SpanStatusCode, TraceFlags, trace, type Context, type Span, type Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { AppError } from "../errors/index.js";
import { redactString } from "./log.js";

export const TRACER_NAME = "sentinelvoice";

/** One span name per lifecycle stage (design Observability). */
export const spanNames = {
  inbound: "sv.inbound",
  consent: "sv.consent",
  auth: "sv.auth",
  turn: "sv.turn",
  extraction: "sv.extraction",
  rules: "sv.rules",
  ticket: "sv.ticket",
  audit_write: "sv.audit_write",
  handoff: "sv.handoff",
  /** One retry attempt of a stored ticket by the background worker (T-042). */
  ticket_retry: "sv.ticket_retry",
  /** One admin API request (T-050). */
  admin_request: "sv.admin_request",
} as const;
export type Stage = keyof typeof spanNames;

/** Attribute names that may appear on a span (written as "sv.<name>"). Extend deliberately, never with free text. */
export const allowedSpanAttributes = [
  "tenant_ref",
  "call_ref",
  "event_kind",
  "state",
  "to_state",
  "outcome",
  "reason_code",
  "severity_level",
  "matrix_version",
  "review_flag",
  "critical",
  "escalated",
  "attempt",
  "count",
  "audit_event",
  "error_code",
  "error_name",
  /** Admin route template, for example "/admin/api/v1/tickets/:reportId"; never the requested URL. */
  "route",
  "method",
  "status_code",
  /** The signed-in user's roles, comma-separated role names only. */
  "roles",
] as const;
export type SpanAttributeName = (typeof allowedSpanAttributes)[number];
export type SpanAttributes = Partial<Record<SpanAttributeName, string | number | boolean | undefined>>;

const allowed: ReadonlySet<string> = new Set(allowedSpanAttributes);

/** The sanitized "sv."-prefixed attributes for a span; unknown names and non-scalar values are dropped. */
export function spanAttributes(input: Readonly<Record<string, unknown>>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [name, value] of Object.entries(input)) {
    if (!allowed.has(name)) continue;
    if (typeof value === "boolean") out[`sv.${name}`] = value;
    else if (typeof value === "number") {
      if (Number.isFinite(value)) out[`sv.${name}`] = value;
    } else if (typeof value === "string") {
      const redacted = redactString(value);
      out[`sv.${name}`] = /\s/.test(redacted) ? "[text]" : redacted;
    }
  }
  return out;
}

/** Code and class name of an error, as the logger reduces them; never its message. */
function errorAttributes(error: unknown): SpanAttributes {
  if (error instanceof AppError) return { error_code: error.code, error_name: error.name };
  if (error instanceof Error) return { error_code: "SV-UNEXPECTED", error_name: error.name };
  return { error_code: "SV-UNEXPECTED", error_name: "NonError" };
}

export interface StageSpan {
  /** Adds allowlisted attributes. */
  set(attributes: SpanAttributes): void;
  /**
   * Marks the stage failed without throwing (for stages that recover, such as a model timeout). Without an error,
   * only the status is set; the outcome attribute says what failed.
   */
  fail(error?: unknown): void;
  /** Context whose active span is this one, for child stages. */
  readonly context: Context;
}

function derivedContext(seed: string): Context {
  const digest = createHash("sha256").update(seed).digest("hex");
  return trace.setSpanContext(ROOT_CONTEXT, { traceId: digest.slice(0, 32), spanId: digest.slice(32, 48), traceFlags: TraceFlags.SAMPLED, isRemote: true });
}

/** Spans for calls. Uses the given tracer, or the global one (a no-op until a provider is registered). */
export class CallTracing {
  constructor(private readonly tracer: Tracer = trace.getTracer(TRACER_NAME)) {}

  /** Parent context shared by every span of one call: a sampled remote parent with IDs derived from the call reference. */
  callContext(callRef: string): Context {
    return derivedContext(`trace:${callRef}`);
  }

  /**
   * Parent context shared by every retry of one stored ticket, derived from its idempotency key (already a
   * SHA-256 hex digest), so all attempts of a ticket form one trace across worker runs and instances.
   */
  ticketContext(idempotencyKey: string): Context {
    return derivedContext(`ticket:${idempotencyKey}`);
  }

  /**
   * Starts a span the caller ends, for work whose start and end are in different callbacks (Fastify request
   * hooks). The span has no parent: each admin request is its own trace.
   */
  begin(stage: Stage, attributes: SpanAttributes): StageSpan & { end(): void } {
    const { span, handle } = this.open(stage, ROOT_CONTEXT, attributes);
    return { ...handle, end: () => span.end() };
  }

  /** Runs fn inside a span for the stage. The span ends when fn settles; a throw sets status ERROR and rethrows. */
  async inSpan<T>(stage: Stage, parent: Context, attributes: SpanAttributes, fn: (span: StageSpan) => Promise<T>): Promise<T> {
    const { span, handle } = this.open(stage, parent, attributes);
    try {
      return await fn(handle);
    } catch (error) {
      this.markFailed(span, error);
      throw error;
    } finally {
      span.end();
    }
  }

  /** Synchronous variant of inSpan. */
  inSpanSync<T>(stage: Stage, parent: Context, attributes: SpanAttributes, fn: (span: StageSpan) => T): T {
    const { span, handle } = this.open(stage, parent, attributes);
    try {
      return fn(handle);
    } catch (error) {
      this.markFailed(span, error);
      throw error;
    } finally {
      span.end();
    }
  }

  private open(stage: Stage, parent: Context, attributes: SpanAttributes): { span: Span; handle: StageSpan } {
    const span = this.tracer.startSpan(spanNames[stage], { attributes: spanAttributes(attributes) }, parent);
    const handle: StageSpan = {
      set: (more) => span.setAttributes(spanAttributes(more)),
      fail: (...error: unknown[]) => {
        if (error.length === 0) span.setStatus({ code: SpanStatusCode.ERROR });
        else this.markFailed(span, error[0]);
      },
      context: trace.setSpan(parent, span),
    };
    return { span, handle };
  }

  private markFailed(span: Span, error: unknown): void {
    span.setAttributes(spanAttributes(errorAttributes(error)));
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
}

/**
 * Starts span export when an OTLP endpoint is configured (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or
 * OTEL_EXPORTER_OTLP_ENDPOINT, read by the exporter itself) and registers the provider globally. Returns the
 * provider so the caller can flush and shut it down, or undefined when no endpoint is set (spans are not recorded).
 */
export function startTraceExport(environment: Readonly<Record<string, string | undefined>>): TracerProvider | undefined {
  const configured = [environment["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"], environment["OTEL_EXPORTER_OTLP_ENDPOINT"]].some((value) => value !== undefined && value.trim() !== "");
  if (!configured) return undefined;
  const provider = new TracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
  trace.setGlobalTracerProvider(provider);
  return provider;
}
