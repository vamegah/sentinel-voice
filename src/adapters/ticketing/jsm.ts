// Jira Service Management adapter (T-043; D-09: mock-tested only, never called live). Contract from the
// JSM Cloud REST API reference, read 2026-12-26 (INT-35):
//   POST /rest/servicedeskapi/request with serviceDeskId, requestTypeId and requestFieldValues (summary,
//   description) creates a customer request; the response carries issueKey (for example HELPDESK-1).
//   GET /rest/servicedeskapi/request lists the caller's requests and takes searchTerm and serviceDeskId.
//   Basic auth with the Atlassian account email and an API token (basic-auth-for-rest-apis page).
// Idempotency: the summary carries a marker from our idempotency key; each attempt first searches for it
// and accepts only a request whose summary contains the exact marker. Which fields searchTerm matches is
// UNVERIFIED (INT-35); if it does not match summaries, a retry after a lost acknowledgement could create a
// second request.
import { ExternalFailureError } from "../../errors/index.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TicketPort, TicketResult } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";
import { checkedReference, descriptionOf, resolveTarget, summaryOf, under, vendorRequest, VENDOR_TIMEOUT_MS } from "./vendor-common.js";

/** The marker in the summary: SV- and the first 16 characters of the idempotency key. */
export function jsmMarker(idempotencyKey: string): string {
  return `[SV-${idempotencyKey.slice(0, 16)}]`;
}

export interface JsmOptions {
  readonly secrets: SecretsPort;
  readonly ticketingFor: (context: TenantContext) => Promise<TenantConfig["ticketing"]>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export class JsmTicketing implements TicketPort {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: JsmOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  async create(context: TenantContext, payload: Readonly<Record<string, unknown>>, idempotencyKey: string): Promise<TicketResult> {
    if (!/^[0-9a-f]{64}$/.test(idempotencyKey)) throw new ExternalFailureError("ticketing");
    const ticketing = await this.options.ticketingFor(context);
    if (ticketing.kind !== "jsm") throw new ExternalFailureError("ticketing");
    const target = await resolveTarget(this.options.secrets, context, ticketing);
    const { service_desk_id: serviceDeskId, request_type_id: requestTypeId } = target.options;
    if (serviceDeskId === undefined || requestTypeId === undefined) throw new ExternalFailureError("ticketing");
    const timeout = this.options.timeoutMs ?? VENDOR_TIMEOUT_MS;
    const marker = jsmMarker(idempotencyKey);
    const requests = under(target.baseUrl, "/rest/servicedeskapi/request");

    const search = new URL(requests);
    search.searchParams.set("searchTerm", marker);
    search.searchParams.set("serviceDeskId", serviceDeskId);
    const found = await vendorRequest(this.fetchImpl, search, { method: "GET", authorization: target.authorization }, timeout);
    if (found.status !== 200) throw new ExternalFailureError("ticketing");
    const values = (found.json as { values?: { issueKey?: unknown; requestFieldValues?: { fieldId?: unknown; value?: unknown }[] }[] } | undefined)?.values ?? [];
    const existing = values.find((request) => request.requestFieldValues?.some((field) => field.fieldId === "summary" && typeof field.value === "string" && field.value.includes(marker)));
    if (existing !== undefined) return { status: "acked", reference: checkedReference(existing.issueKey) };

    const body = JSON.stringify({
      serviceDeskId,
      requestTypeId,
      requestFieldValues: { summary: summaryOf(payload, marker), description: descriptionOf(payload) },
    });
    const created = await vendorRequest(this.fetchImpl, requests, { method: "POST", authorization: target.authorization, body }, timeout);
    if (created.status !== 201 && created.status !== 200) throw new ExternalFailureError("ticketing");
    return { status: "acked", reference: checkedReference((created.json as { issueKey?: unknown } | undefined)?.issueKey) };
  }
}
