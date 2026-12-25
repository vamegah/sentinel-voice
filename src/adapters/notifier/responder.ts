// Responder notifier (T-041; requirements 3 "Priya" and 4.3; D-01; contracts/schemas/responder-notice.schema.json).
// notifyResponder first stores the notice for the dashboard (responder_notices, migration 0002) and returns
// once it is stored, so the record exists before the orchestrator starts the responder dial. Then, if the
// tenant has a notification webhook, it sends the notice in the background: the report's fields so far and
// its stored redacted transcript, signed like the ticket webhook (HMAC-SHA256, Idempotency-Key = notice ID).
// A slow or failing webhook never delays the call; its outcome is recorded as the notice's delivery status.
// One notice per report and reason: a retried call to notifyResponder stores and sends nothing new.
import { createHash } from "node:crypto";
import type { IncidentSlots } from "../../domain/slots.js";
import type { SeverityLevel } from "../../domain/severity.js";
import { errorFields, type Logger } from "../../observability/log.js";
import type { ClockPort } from "../../ports/clock.js";
import type { SecretsPort } from "../../ports/secrets.js";
import type { NotifierPort, ResponderNotice } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";
import { ticketSignature } from "../ticketing/webhook.js";

export type DeliveryStatus = "recorded" | "delivered" | "failed" | "not_configured";

export interface StoredNotice {
  readonly noticeId: string;
  readonly reportId: string;
  readonly correlationId: string;
  readonly reasonCode: ResponderNotice["reasonCode"];
  readonly severityLevel: SeverityLevel;
  readonly deliveryStatus: DeliveryStatus;
  readonly createdAt: Date;
}

/** Where notices are kept for the dashboard. PostgreSQL: repositories.notices. */
export interface NoticeStore {
  /** Returns false when the report already has a notice for this reason. */
  insert(context: TenantContext, notice: StoredNotice): Promise<boolean>;
  setDelivery(context: TenantContext, noticeId: string, status: DeliveryStatus, at: Date): Promise<void>;
}

/** Read access to the stored report and its redacted transcript. */
export interface ReportReader {
  slots(context: TenantContext, reportId: string): Promise<IncidentSlots | undefined>;
  /** Redacted segments, oldest first. */
  transcript(context: TenantContext, reportId: string): Promise<readonly string[]>;
}

export interface ResponderNotifierOptions {
  readonly store: NoticeStore;
  readonly reports: ReportReader;
  readonly secrets: SecretsPort;
  readonly configFor: (context: TenantContext) => Promise<TenantConfig>;
  readonly clock: ClockPort;
  readonly logger: Logger;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export const NOTICE_TIMEOUT_MS = 5000;
const MAX_TRANSCRIPT_SEGMENTS = 20;

/** Stable notice ID per tenant, report and reason, laid out as a UUID (version 8, RFC 9562). */
export function noticeIdFor(tenantId: string, reportId: string, reasonCode: string): string {
  const hex = createHash("sha256").update(`notice:${tenantId}:${reportId}:${reasonCode}`).digest("hex");
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isAllowedEndpoint(url: URL): boolean {
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return (url.protocol === "https:" || (url.protocol === "http:" && local)) && url.username === "" && url.password === "";
}

export class ResponderNotifier implements NotifierPort {
  private readonly pending = new Set<Promise<void>>();
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ResponderNotifierOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? NOTICE_TIMEOUT_MS;
  }

  async notifyResponder(context: TenantContext, notice: ResponderNotice): Promise<void> {
    const config = await this.options.configFor(context);
    const createdAt = this.options.clock.now();
    const stored: StoredNotice = {
      noticeId: noticeIdFor(context.tenantId, notice.reportId, notice.reasonCode),
      reportId: notice.reportId,
      correlationId: notice.correlationId,
      reasonCode: notice.reasonCode,
      severityLevel: notice.severityLevel,
      deliveryStatus: config.notifier === undefined ? "not_configured" : "recorded",
      createdAt,
    };
    // Awaited: the dashboard record exists before the caller of notifyResponder goes on (before the dial).
    if (!(await this.options.store.insert(context, stored))) return;
    const webhook = config.notifier;
    if (webhook === undefined) return;
    const delivery = this.deliver(context, webhook, stored).finally(() => {
      this.pending.delete(delivery);
    });
    this.pending.add(delivery);
  }

  /** Waits for webhook deliveries in progress (tests and shutdown). */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private async deliver(context: TenantContext, webhook: NonNullable<TenantConfig["notifier"]>, notice: StoredNotice): Promise<void> {
    const log = this.options.logger.child({ correlationId: notice.correlationId, fields: { tenant_ref: context.tenantRef, dependency: "notifier", reason_code: notice.reasonCode } });
    let status: DeliveryStatus = "failed";
    try {
      const endpoint = new URL(await this.options.secrets.resolve(context, webhook.endpoint_ref));
      const key = await this.options.secrets.resolve(context, webhook.credentials_ref);
      if (!isAllowedEndpoint(endpoint)) throw new RangeError("notifier endpoint must be https");
      const slots = (await this.options.reports.slots(context, notice.reportId)) ?? {};
      const incident: Record<string, unknown> = {};
      for (const field of ["location", "hazard_type", "people_involved", "immediate_risk", "corrective_action_taken", "regulatory_category"] as const) {
        if (slots[field] !== undefined) incident[field] = slots[field];
      }
      const transcript = (await this.options.reports.transcript(context, notice.reportId)).filter((segment) => segment !== "").slice(-MAX_TRANSCRIPT_SEGMENTS);
      const body = JSON.stringify({
        schema_version: "1.0.0",
        notice_id: notice.noticeId,
        report_id: notice.reportId,
        correlation_id: notice.correlationId,
        created_at: notice.createdAt.toISOString(),
        reason_code: notice.reasonCode,
        severity_level: notice.severityLevel,
        incident,
        transcript,
      });
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": notice.noticeId, "x-sentinel-signature": ticketSignature(key, body) },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      await response.text();
      status = response.ok ? "delivered" : "failed";
      if (!response.ok) log.warn("notifier.http_error", { http_status: response.status });
    } catch (error) {
      log.warn("notifier.delivery_failed", errorFields(error));
    }
    try {
      await this.options.store.setDelivery(context, notice.noticeId, status, this.options.clock.now());
    } catch (error) {
      log.error("notifier.status_write_failed", errorFields(error));
    }
    log.info("notifier.delivery", { status });
  }
}
