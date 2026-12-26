// Shared parts of the ServiceNow and JSM adapters (T-043; D-09: tested against mock servers only).
// The input is the ticket body from contracts/schemas/ticket-webhook.schema.json; the vendor record gets a
// short summary and a plain-text description built from it with fixed wording, no model text. The reporter
// is identified by token only. Neither vendor documents an idempotency key, so each adapter stores a marker
// derived from our idempotency key and looks for it before creating (at-least-once plus deduplication).
import { ExternalFailureError, ExternalTimeoutError } from "../../errors/index.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";

export const VENDOR_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface VendorTarget {
  readonly baseUrl: URL;
  readonly authorization: string;
  readonly options: NonNullable<TenantConfig["ticketing"]["options"]>;
}

/** Resolves the instance URL and basic-auth credentials ("user:secret") of a tenant's ticketing system. */
export async function resolveTarget(secrets: SecretsPort, context: TenantContext, ticketing: TenantConfig["ticketing"]): Promise<VendorTarget> {
  let base: URL;
  let credentials: string;
  try {
    base = new URL(await secrets.resolve(context, ticketing.endpoint_ref));
    credentials = await secrets.resolve(context, ticketing.credentials_ref);
  } catch (error) {
    throw new ExternalFailureError("ticketing", { cause: error });
  }
  const local = base.hostname === "127.0.0.1" || base.hostname === "localhost";
  if (!(base.protocol === "https:" || (base.protocol === "http:" && local)) || base.username !== "" || base.password !== "" || base.search !== "") {
    throw new ExternalFailureError("ticketing");
  }
  if (!/^[^:\s]+:\S+$/.test(credentials)) throw new ExternalFailureError("ticketing");
  return { baseUrl: base, authorization: `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`, options: ticketing.options ?? {} };
}

/** URL for a path under the instance (the instance URL may itself carry a base path). */
export function under(base: URL, path: string): URL {
  return new URL(`${base.pathname.replace(/\/+$/, "")}${path}`, base);
}

/** One HTTP exchange with a timeout. Every failure becomes ExternalTimeoutError or ExternalFailureError. */
export async function vendorRequest(fetchImpl: typeof fetch, url: URL, init: { method: string; authorization: string; body?: string }, timeoutMs: number): Promise<{ status: number; json: unknown }> {
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, {
      method: init.method,
      headers: { accept: "application/json", authorization: init.authorization, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    text = await response.text();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw new ExternalTimeoutError("ticketing", timeoutMs);
    throw new ExternalFailureError("ticketing", { cause: error });
  }
  if (text.length > MAX_RESPONSE_BYTES) throw new ExternalFailureError("ticketing");
  let json: unknown;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

interface TicketBody {
  report_id?: unknown;
  reporter_token?: unknown;
  escalated?: unknown;
  severity?: { level?: unknown; matrix_version?: unknown };
  incident?: Record<string, unknown>;
}

const severityLevels = ["S1", "S2", "S3", "S4"] as const;
export type Level = (typeof severityLevels)[number];

export function levelOf(payload: Readonly<Record<string, unknown>>): Level {
  const level = (payload as TicketBody).severity?.level;
  return typeof level === "string" && (severityLevels as readonly string[]).includes(level) ? (level as Level) : "S1";
}

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = value.replace(/\s+/g, " ").trim();
  return flat === "" ? undefined : flat.slice(0, limit);
}

/** Short title, at most 160 characters: level, escalation flag, hazard and location. */
export function summaryOf(payload: Readonly<Record<string, unknown>>, marker: string): string {
  const body = payload as TicketBody;
  const hazard = text(body.incident?.["hazard_type"], 70) ?? "Safety report";
  const location = text(body.incident?.["location"], 50);
  const prefix = `[${levelOf(payload)}]${body.escalated === true ? " [ESCALATED]" : ""}`;
  return `${prefix} ${hazard}${location === undefined ? "" : ` at ${location}`} ${marker}`.slice(0, 160);
}

/** Plain-text description of the report fields, in fixed wording. */
export function descriptionOf(payload: Readonly<Record<string, unknown>>): string {
  const body = payload as TicketBody;
  const incident = body.incident ?? {};
  const people = incident["people_involved"] as { count?: unknown; injured_count?: unknown; injury_type?: unknown } | undefined;
  const lines = [
    "SentinelVoice safety report.",
    `Severity: ${levelOf(payload)} (rules matrix ${String(body.severity?.matrix_version ?? "unknown")}).`,
    body.escalated === true ? "Escalated to the on-call responder during the call; fields may be incomplete." : undefined,
    text(incident["location"], 500) === undefined ? undefined : `Location: ${String(text(incident["location"], 500))}`,
    text(incident["hazard_type"], 500) === undefined ? undefined : `What happened: ${String(text(incident["hazard_type"], 500))}`,
    people === undefined ? undefined : `People involved: ${String(people.count)}${people.injured_count === undefined ? "" : `, ${String(people.injured_count)} injured`}${people.injury_type === undefined ? "" : ` (${String(people.injury_type)})`}`,
    typeof incident["immediate_risk"] === "string" ? `Immediate danger: ${incident["immediate_risk"]}` : undefined,
    text(incident["corrective_action_taken"], 500) === undefined ? undefined : `Action taken: ${String(text(incident["corrective_action_taken"], 500))}`,
    text(incident["regulatory_category"], 500) === undefined ? undefined : `Regulatory category: ${String(text(incident["regulatory_category"], 500))}`,
    `Report ID: ${String(body.report_id)}. Reporter token: ${String(body.reporter_token)}.`,
  ];
  return lines.filter((line): line is string => line !== undefined).join("\n");
}

/** References are read back to the caller, so only A-Z, 0-9 and "-" pass (llm-tools createTicketOutput rule). */
export function checkedReference(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z0-9-]{4,32}$/.test(value)) throw new ExternalFailureError("ticketing");
  return value;
}
