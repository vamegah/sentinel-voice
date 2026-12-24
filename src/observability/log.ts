// Structured logger with redaction and correlation IDs (T-011; requirements 4.6, design Observability).
// Rules enforced here, not left to callers:
// - Every record carries exactly one correlation_id.
// - Only allowlisted field names are written; anything else is dropped and only its name is reported.
// - String values are redacted (emails, phone numbers, 4-digit employee IDs) and truncated.
// - Objects, arrays and error messages are never written; errors are reduced to their code and name.
// No transcript text, phone number or employee ID can reach the log through this module.
import type { ClockPort } from "../ports/clock.js";
import { AppError } from "../errors/index.js";

export const logLevels = ["trace", "debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof logLevels)[number];

/** Field names that may appear in a log record. Extend deliberately, never with free-text fields. */
export const allowedLogFields = [
  "tenant_ref",
  "call_ref",
  "state",
  "from_state",
  "to_state",
  "status",
  "reason_code",
  "severity_level",
  "error_code",
  "error_name",
  "dependency",
  "route",
  "http_status",
  "duration_ms",
  "timeout_ms",
  "attempt",
  "count",
  "matrix_version",
] as const;
export type AllowedLogField = (typeof allowedLogFields)[number];

export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Partial<Record<AllowedLogField, LogValue>> & Record<string, unknown>;

export interface Logger {
  trace(event: string, fields?: LogFields): void;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** Returns a logger bound to a correlation ID and optional fields; every record it writes carries them. */
  child(binding: { correlationId?: string; fields?: LogFields }): Logger;
}

export type LogSink = (line: string) => void;

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly clock: ClockPort;
  readonly sink?: LogSink;
  readonly correlationId?: string;
}

const maxStringLength = 128;
const allowedSet: ReadonlySet<string> = new Set(allowedLogFields);
const eventPattern = /^[a-z][a-z0-9_.]{0,63}$/;
const correlationPattern = /^[A-Za-z0-9-]{1,64}$/;

const emailPattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Seven or more digits, optionally with a leading + and common separators: phone numbers.
const phonePattern = /\+?\d(?:[\s().-]*\d){6,}/g;
// Any standalone run of exactly four digits: possible employee ID (requirements 4.2).
const fourDigitPattern = /(?<!\d)\d{4}(?!\d)/g;

// Opaque identifiers the service generates itself (tokens, UUIDs, SHA-256 refs). They carry no personal
// data, so they pass unchanged; any other string is redacted.
const opaqueIdentifierPattern =
  /^(?:tok_[A-Za-z0-9]{16,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|sha256:[0-9a-f]{16,64})$/;

/** Redacts emails, phone numbers and 4-digit IDs, removes control characters, and truncates. */
export function redactString(value: string): string {
  if (opaqueIdentifierPattern.test(value)) return value;
  const cleaned = value
    .replace(/\p{Cc}/gu, " ")
    .replace(emailPattern, "[email]")
    .replace(phonePattern, "[phone]")
    .replace(fourDigitPattern, "[digits]");
  return cleaned.length > maxStringLength ? `${cleaned.slice(0, maxStringLength)}[truncated]` : cleaned;
}

function sanitizeValue(value: unknown): LogValue | typeof dropped {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const redacted = redactString(value);
    // Allowed fields hold codes, states, routes and refs. Anything that looks like prose (contains
    // whitespace) is replaced, so caller speech cannot reach the log even through an allowed field.
    return /\s/.test(redacted) ? "[text]" : redacted;
  }
  return dropped;
}
const dropped = Symbol("dropped");

/** Reduces an error to fields that are safe to log: its code (for AppError) and class name. */
export function errorFields(error: unknown): LogFields {
  if (error instanceof AppError) return { error_code: error.code, error_name: error.name };
  if (error instanceof Error) return { error_code: "SV-UNEXPECTED", error_name: error.name };
  return { error_code: "SV-UNEXPECTED", error_name: "NonError" };
}

function sanitizeFields(fields: LogFields | undefined): { kept: Record<string, LogValue>; droppedNames: string[] } {
  const kept: Record<string, LogValue> = {};
  const droppedNames: string[] = [];
  if (fields === undefined) return { kept, droppedNames };
  for (const [name, raw] of Object.entries(fields)) {
    if (!allowedSet.has(name)) {
      droppedNames.push(redactString(name).slice(0, 64));
      continue;
    }
    const value = sanitizeValue(raw);
    if (value === dropped) {
      droppedNames.push(name);
      continue;
    }
    if (value !== undefined) kept[name] = value;
  }
  return { kept, droppedNames };
}

const defaultSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

class StructuredLogger implements Logger {
  constructor(
    private readonly options: Required<Pick<LoggerOptions, "level" | "clock" | "sink">>,
    private readonly correlationId: string,
    private readonly bound: Record<string, LogValue>,
  ) {}

  trace(event: string, fields?: LogFields): void {
    this.write("trace", event, fields);
  }
  debug(event: string, fields?: LogFields): void {
    this.write("debug", event, fields);
  }
  info(event: string, fields?: LogFields): void {
    this.write("info", event, fields);
  }
  warn(event: string, fields?: LogFields): void {
    this.write("warn", event, fields);
  }
  error(event: string, fields?: LogFields): void {
    this.write("error", event, fields);
  }

  child(binding: { correlationId?: string; fields?: LogFields }): Logger {
    const { kept } = sanitizeFields(binding.fields);
    const correlationId =
      binding.correlationId !== undefined && correlationPattern.test(binding.correlationId)
        ? binding.correlationId
        : binding.correlationId === undefined
          ? this.correlationId
          : "invalid";
    return new StructuredLogger(this.options, correlationId, { ...this.bound, ...kept });
  }

  private write(level: LogLevel, event: string, fields: LogFields | undefined): void {
    if (logLevels.indexOf(level) < logLevels.indexOf(this.options.level)) return;
    const { kept, droppedNames } = sanitizeFields(fields);
    const record: Record<string, unknown> = {
      ts: this.options.clock.now().toISOString(),
      level,
      event: eventPattern.test(event) ? event : "invalid_event",
      ...this.bound,
      ...kept,
      correlation_id: this.correlationId,
    };
    if (droppedNames.length > 0) record["dropped_fields"] = droppedNames.join(",");
    this.options.sink(JSON.stringify(record));
  }
}

export function createLogger(options: LoggerOptions): Logger {
  const correlationId =
    options.correlationId !== undefined && correlationPattern.test(options.correlationId) ? options.correlationId : "system";
  return new StructuredLogger(
    { level: options.level, clock: options.clock, sink: options.sink ?? defaultSink },
    correlationId,
    {},
  );
}
