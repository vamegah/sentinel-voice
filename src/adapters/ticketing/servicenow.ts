// ServiceNow adapter (T-043; D-09: mock-tested only, never called live). Contract from the Table API
// reference, Zurich release, page updated 2025-07-31, read 2026-12-26 (INT-34):
//   POST /api/now/table/{tableName} with Accept and Content-Type application/json and basic auth inserts one
//   record and answers 201 with {"result": {..., "number": "INC0000046", "sys_id": "...", "correlation_id": ...}}.
//   GET /api/now/table/{tableName} takes sysparm_query, sysparm_limit and sysparm_fields.
// Idempotency: the record's correlation_id holds our idempotency key; each attempt first looks it up, so a
// retry after a lost acknowledgement returns the existing record. That correlation_id accepts a 64-character
// value and is searchable on the tenant's table are UNVERIFIED (INT-34).
import { ExternalFailureError } from "../../errors/index.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { TicketPort, TicketResult } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";
import { checkedReference, descriptionOf, levelOf, resolveTarget, summaryOf, under, vendorRequest, VENDOR_TIMEOUT_MS } from "./vendor-common.js";

/** urgency and impact (1 high, 2 medium, 3 low) from the rules-engine level. */
const urgencyFor = { S1: "1", S2: "2", S3: "3", S4: "3" } as const;

export interface ServiceNowOptions {
  readonly secrets: SecretsPort;
  readonly ticketingFor: (context: TenantContext) => Promise<TenantConfig["ticketing"]>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export class ServiceNowTicketing implements TicketPort {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ServiceNowOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  async create(context: TenantContext, payload: Readonly<Record<string, unknown>>, idempotencyKey: string): Promise<TicketResult> {
    if (!/^[0-9a-f]{64}$/.test(idempotencyKey)) throw new ExternalFailureError("ticketing");
    const ticketing = await this.options.ticketingFor(context);
    if (ticketing.kind !== "servicenow") throw new ExternalFailureError("ticketing");
    const target = await resolveTarget(this.options.secrets, context, ticketing);
    const table = target.options.table ?? "incident";
    const timeout = this.options.timeoutMs ?? VENDOR_TIMEOUT_MS;
    const tableUrl = under(target.baseUrl, `/api/now/table/${table}`);

    const lookup = new URL(tableUrl);
    lookup.searchParams.set("sysparm_query", `correlation_id=${idempotencyKey}`);
    lookup.searchParams.set("sysparm_limit", "1");
    lookup.searchParams.set("sysparm_fields", "number,sys_id,correlation_id");
    const found = await vendorRequest(this.fetchImpl, lookup, { method: "GET", authorization: target.authorization }, timeout);
    if (found.status !== 200) throw new ExternalFailureError("ticketing");
    const existing = (found.json as { result?: { number?: unknown; correlation_id?: unknown }[] } | undefined)?.result?.find((row) => row.correlation_id === idempotencyKey);
    if (existing !== undefined) return { status: "acked", reference: checkedReference(existing.number) };

    const level = levelOf(payload);
    const body = JSON.stringify({
      short_description: summaryOf(payload, "").trim(),
      description: descriptionOf(payload),
      urgency: urgencyFor[level],
      impact: urgencyFor[level],
      correlation_id: idempotencyKey,
      correlation_display: "SentinelVoice",
    });
    const created = await vendorRequest(this.fetchImpl, tableUrl, { method: "POST", authorization: target.authorization, body }, timeout);
    if (created.status !== 201) throw new ExternalFailureError("ticketing");
    return { status: "acked", reference: checkedReference((created.json as { result?: { number?: unknown } } | undefined)?.result?.number) };
  }
}
