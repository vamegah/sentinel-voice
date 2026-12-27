// Shared HTTP handling for the Anthropic and Gemini LLM adapters (T-049). Same limits and error mapping as the
// OpenAI adapter (T-034): a timeout becomes ExternalTimeoutError("llm"); any other failure, a non-2xx status,
// an oversized or non-JSON body becomes ExternalFailureError("llm"). Response bodies, keys and caller text are
// never logged; only the status, duration and counts are.
import { ExternalFailureError, ExternalTimeoutError } from "../../errors/index.js";
import { errorFields, type Logger } from "../../observability/log.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";
import { flowAllowed, llmEndpointFor, type ResidencySettings } from "../../tenancy/region.js";
import { OPENAI_TIMEOUT_MS } from "./openai.js";

const MAX_RESPONSE_BYTES = 256 * 1024;

export interface LlmHttpOptions {
  readonly secrets: SecretsPort;
  /** The tenant's LLM settings (tenant config `llm`), from the verified tenant only. */
  readonly llmConfigFor: (context: TenantContext) => Promise<TenantConfig["llm"]>;
  /** Overrides the endpoint URL. https only; http only for 127.0.0.1 and localhost (tests). */
  readonly endpoint?: URL;
  /** Region and opt-in (T-046); when given, a denied LLM flow is refused before anything is sent. */
  readonly residencyFor?: (context: TenantContext) => Promise<ResidencySettings>;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  readonly fetch?: typeof fetch;
}

export function checkEndpointOverride(url: URL | undefined): void {
  if (url === undefined) return;
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (!(url.protocol === "https:" || (url.protocol === "http:" && local)) || url.username !== "" || url.password !== "" || url.search !== "") {
    throw new RangeError("endpoint must be https (http only for localhost) without credentials or query");
  }
}

export function checkTimeout(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? OPENAI_TIMEOUT_MS.default;
  if (!Number.isInteger(value) || value < OPENAI_TIMEOUT_MS.min || value > OPENAI_TIMEOUT_MS.max) {
    throw new RangeError(`timeoutMs must be a whole number from ${String(OPENAI_TIMEOUT_MS.min)} to ${String(OPENAI_TIMEOUT_MS.max)}`);
  }
  return value;
}

/** Loads the tenant's LLM config for the expected provider, checks residency and resolves the API key. */
export async function prepare(
  options: LlmHttpOptions,
  context: TenantContext,
  provider: "anthropic" | "gemini",
): Promise<{ llm: TenantConfig["llm"]; apiKey: string }> {
  const llm = await options.llmConfigFor(context);
  if (llm.provider !== provider) throw new ExternalFailureError("llm");
  if (options.residencyFor !== undefined) {
    const residency = await options.residencyFor(context);
    if (!flowAllowed(residency, { kind: "llm", region: llmEndpointFor(llm, context.region).region })) {
      options.logger?.warn("llm.residency_blocked", { tenant_ref: context.tenantRef, reason_code: "residency_blocked" });
      throw new ExternalFailureError("llm");
    }
  }
  try {
    return { llm, apiKey: await options.secrets.resolve(context, llm.api_key_ref) };
  } catch (error) {
    throw new ExternalFailureError("llm", { cause: error });
  }
}

/** POSTs a JSON body and returns the parsed JSON response. */
export async function postJson(
  options: LlmHttpOptions,
  context: TenantContext,
  url: URL,
  headers: Readonly<Record<string, string>>,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const fetchImpl = options.fetch ?? fetch;
  const log = options.logger?.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef, dependency: "llm" } });
  const started = Date.now();
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_RESPONSE_BYTES) throw new ExternalFailureError("llm");
    text = await response.text();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      log?.warn("llm.timeout", { timeout_ms: timeoutMs });
      throw new ExternalTimeoutError("llm", timeoutMs);
    }
    log?.warn("llm.request_failed", errorFields(error));
    throw error instanceof ExternalFailureError ? error : new ExternalFailureError("llm", { cause: error });
  }
  const durationMs = Date.now() - started;
  if (!response.ok) {
    log?.warn("llm.http_error", { http_status: response.status, duration_ms: durationMs });
    throw new ExternalFailureError("llm");
  }
  if (text.length > MAX_RESPONSE_BYTES) throw new ExternalFailureError("llm");
  try {
    const parsed: unknown = JSON.parse(text);
    log?.debug("llm.response", { http_status: response.status, duration_ms: durationMs });
    return parsed;
  } catch {
    log?.warn("llm.bad_body", { http_status: response.status });
    throw new ExternalFailureError("llm");
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
