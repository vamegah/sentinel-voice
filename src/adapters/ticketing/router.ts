// Picks the ticketing adapter from the tenant's config (D-09): webhook (live), ServiceNow and JSM
// (mock-tested only, T-043). The kind comes from the verified tenant's stored config, never the request.
import { ExternalFailureError } from "../../errors/index.js";
import type { TicketPort, TicketResult } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";

export class TicketingRouter implements TicketPort {
  constructor(
    private readonly ticketingFor: (context: TenantContext) => Promise<TenantConfig["ticketing"]>,
    private readonly adapters: Readonly<Record<TenantConfig["ticketing"]["kind"], TicketPort>>,
  ) {}

  async create(context: TenantContext, payload: Readonly<Record<string, unknown>>, idempotencyKey: string): Promise<TicketResult> {
    const kind = (await this.ticketingFor(context)).kind;
    const adapter = this.adapters[kind] as TicketPort | undefined;
    if (adapter === undefined) throw new ExternalFailureError("ticketing");
    return adapter.create(context, payload, idempotencyKey);
  }
}
