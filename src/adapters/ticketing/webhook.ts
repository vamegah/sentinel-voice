// Custom webhook ticketing adapter (T-036 path, decision 0005 item 8; requirements 4.4; D-09 "webhook live
// first"; contracts/schemas/ticket-webhook.schema.json for the body).
// Request: POST <tenant endpoint> with the contract body as JSON and these headers (SentinelVoice's own
// webhook protocol, documented in docs/operations.md):
//   Content-Type: application/json
//   Idempotency-Key: the payload's idempotency_key (the receiver drops repeats)
//   X-Sentinel-Signature: sha256=<hex HMAC-SHA256 of the exact body bytes, keyed with the tenant's ticket key>
// Response: 2xx with a JSON body { "reference": "<A-Z, 0-9 and - only, 4 to 32 characters>" }.
// The endpoint URL and key come from the tenant's ticketing references through SecretsPort and are never
// logged. Only https endpoints are accepted, plus http on 127.0.0.1 or localhost for the local receiver.
// Every failure is ExternalTimeoutError or ExternalFailureError("ticketing"); retries are the orchestrator's
// (same idempotency key; durable retry is T-042).
import { createHmac } from "node:crypto";
import { ExternalFailureError, ExternalTimeoutError } from "../../errors/index.js";
import { errorFields, type Logger } from "../../observability/log.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TicketPort, TicketResult } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";

export const TICKET_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const referencePattern = /^[A-Z0-9-]{4,32}$/;

/** The signature header value for a body: sha256=<hex>. */
export function ticketSignature(key: string, body: string): string {
  return `sha256=${createHmac("sha256", key).update(body, "utf8").digest("hex")}`;
}

export interface WebhookTicketingOptions {
  readonly secrets: SecretsPort;
  /** The tenant's ticketing settings, from the verified tenant. */
  readonly ticketingFor: (context: TenantContext) => Promise<TenantConfig["ticketing"]>;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  readonly fetch?: typeof fetch;
}

function isAllowedEndpoint(url: URL): boolean {
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return (url.protocol === "https:" || (url.protocol === "http:" && local)) && url.username === "" && url.password === "";
}

export class WebhookTicketing implements TicketPort {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: WebhookTicketingOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? TICKET_TIMEOUT_MS;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 30_000) throw new RangeError("timeoutMs must be 100 to 30000");
  }

  async create(context: TenantContext, payload: Readonly<Record<string, unknown>>, idempotencyKey: string): Promise<TicketResult> {
    const ticketing = await this.options.ticketingFor(context);
    if (ticketing.kind !== "webhook") throw new ExternalFailureError("ticketing");
    let endpoint: URL;
    let key: string;
    try {
      endpoint = new URL(await this.options.secrets.resolve(context, ticketing.endpoint_ref));
      key = await this.options.secrets.resolve(context, ticketing.credentials_ref);
    } catch (error) {
      throw new ExternalFailureError("ticketing", { cause: error });
    }
    if (!isAllowedEndpoint(endpoint)) throw new ExternalFailureError("ticketing");
    const body = JSON.stringify(payload);
    const log = this.options.logger?.child({ correlationId: context.correlationId, fields: { tenant_ref: context.tenantRef, dependency: "ticketing" } });
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": idempotencyKey, "x-sentinel-signature": ticketSignature(key, body) },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        log?.warn("ticket.timeout", { timeout_ms: this.timeoutMs });
        throw new ExternalTimeoutError("ticketing", this.timeoutMs);
      }
      log?.warn("ticket.request_failed", errorFields(error));
      throw new ExternalFailureError("ticketing", { cause: error });
    }
    if (!response.ok || text.length > MAX_RESPONSE_BYTES) {
      log?.warn("ticket.http_error", { http_status: response.status });
      throw new ExternalFailureError("ticketing");
    }
    let reference: unknown;
    try {
      reference = (JSON.parse(text) as { reference?: unknown }).reference;
    } catch {
      reference = undefined;
    }
    if (typeof reference !== "string" || !referencePattern.test(reference)) {
      log?.warn("ticket.bad_response", { http_status: response.status });
      throw new ExternalFailureError("ticketing");
    }
    log?.info("ticket.acked", { http_status: response.status });
    return { status: "acked", reference };
  }
}
