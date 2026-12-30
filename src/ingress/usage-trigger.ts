// Twilio UsageTrigger callback (T-071 alarm receiver; contracts/openapi/ingress.json usageTriggerFired; INT-47;
// owner decision 2026-12-29: alert only, never block). Twilio calls CallbackUrl when an account usage trigger
// crosses its value (https://www.twilio.com/docs/usage/api/usage-trigger, read 2026-12-29). Order:
//   1. verify the request like every Twilio request (verify.ts): Account SID shape, tenant from the Account SID,
//      the tenant's auth token, X-Twilio-Signature over the configured public URL. Nothing runs before that.
//   2. parse the documented parameters; anything malformed is 400.
//   3. once per firing (idempotency scope usage_trigger, key = SHA-256 of IdempotencyToken): audit spend_alert,
//      count sv_spend_alerts_total and log spend.alert. A repeat of the same firing changes nothing.
// It never blocks, limits or ends calls: the judge number must stay open (contest rules, D-14). The audit
// record holds the category, the trigger field and the two values only; no Twilio SIDs, URIs or the token.
import { createHash } from "node:crypto";
import { z } from "zod";
import { errorFields, type Logger } from "../observability/log.js";
import type { CallMetrics } from "../observability/metrics.js";
import type { IdempotencyPort } from "../ports/idempotency.js";
import type { AuditPort } from "../ports/services.js";
import { badRequest, unavailable, verifyTwilioRequest, type HttpResult, type TwilioRequest, type VerifyDependencies } from "./verify.js";

export const USAGE_TRIGGER_PATH = "/twilio/usage-trigger";

const amount = z.string().regex(/^[0-9]{1,12}(\.[0-9]{1,6})?$/);
const callbackSchema = z.looseObject({
  UsageTriggerSid: z.string().regex(/^UT[0-9a-fA-F]{32}$/),
  UsageCategory: z.string().regex(/^[a-z0-9-]{1,64}$/),
  TriggerBy: z.enum(["count", "usage", "price"]),
  TriggerValue: amount,
  CurrentValue: amount,
  IdempotencyToken: z.string().min(1).max(256),
  Recurring: z.string().max(16).optional(),
});

export interface UsageTriggerDependencies extends VerifyDependencies {
  readonly audit: AuditPort;
  readonly idempotency: IdempotencyPort;
  readonly logger: Logger;
  readonly metrics?: CallMetrics;
}

const ok: HttpResult = { status: 200, contentType: "text/plain", body: "" };

export function createUsageTriggerRoute(deps: UsageTriggerDependencies): (request: TwilioRequest) => Promise<HttpResult> {
  return async (request) => {
    const log = deps.logger.child({ fields: { route: USAGE_TRIGGER_PATH } });
    const verified = await verifyTwilioRequest(deps, request, log);
    if (!verified.ok) return verified.result;
    const parsed = callbackSchema.safeParse(verified.fields);
    if (!parsed.success) {
      log.warn("spend.alert_rejected", { http_status: 400, tenant_ref: verified.tenant.context.tenantRef });
      return badRequest;
    }
    const fired = parsed.data;
    const context = verified.tenant.context;
    const key = createHash("sha256").update(`usage-trigger:${fired.IdempotencyToken}`).digest("hex");
    try {
      const { replayed } = await deps.idempotency.run(context, "usage_trigger", key, async () => {
        await deps.audit.append(context, {
          eventType: "spend_alert",
          eventKey: `spend.${key.slice(0, 40)}`,
          actor: "system",
          payload: {
            usage_category: fired.UsageCategory,
            trigger_by: fired.TriggerBy,
            trigger_value: fired.TriggerValue,
            current_value: fired.CurrentValue,
            recurring: fired.Recurring === undefined || fired.Recurring === "" ? "none" : fired.Recurring.replace(/[^a-z]/g, "").slice(0, 16) || "none",
          },
        });
        deps.metrics?.spendAlert(context.tenantRef, fired.TriggerBy);
        return { recorded: true };
      });
      log.warn(replayed ? "spend.alert_repeat" : "spend.alert", { tenant_ref: context.tenantRef, reason_code: fired.TriggerBy });
      return ok;
    } catch (error) {
      // Not recorded: 503 so Twilio retries (it retries three times after a 5xx).
      log.error("spend.alert_unrecorded", { tenant_ref: context.tenantRef, http_status: 503, ...errorFields(error) });
      return unavailable;
    }
  };
}
