// Twilio UsageTrigger callback (T-071 alarm receiver; contracts/openapi/ingress.json usageTriggerFired; INT-47;
// owner decision 2026-12-29: alert only, never block; decision 0025 for unsigned callbacks). Twilio calls
// CallbackUrl when an account usage trigger crosses its value (https://www.twilio.com/docs/usage/api/usage-trigger,
// read 2026-12-29). Whether Twilio signs this callback is UNVERIFIED (threat-model F-09), so:
//   - With an X-Twilio-Signature: verify it like every Twilio request (verify.ts). A wrong one is 403 and is
//     logged and counted as bad_signature; no lookup is made.
//   - Without one: logged and counted as missing_signature, then confirmed with Twilio when a confirmation
//     lookup is configured. The tenant comes from the Account SID; only US tenants; at most
//     UNSIGNED_CONFIRMS_PER_TENANT_HOUR lookups per tenant per hour; the fetched trigger must belong to the
//     tenant's account, match the category, field and value, and have fired within UNSIGNED_MAX_AGE_MS.
//     Anything else is 403; Twilio not answering is 503 so Twilio retries.
// Then once per firing (idempotency scope usage_trigger): audit spend_alert, count sv_spend_alerts_total and log
// spend.alert. The key is SHA-256 of IdempotencyToken for a signed callback, and of the trigger SID and the
// fetched fire time for a confirmed one, so copies with another token add nothing. It never blocks, limits or
// ends calls: the judge number must stay open (contest rules, D-14). The audit record holds the category, the
// trigger field, the two values and how it was verified; no Twilio SIDs, URIs or the token.
import { createHash } from "node:crypto";
import { z } from "zod";
import { TenantUnresolvedError } from "../errors/index.js";
import { errorFields, type Logger } from "../observability/log.js";
import type { CallMetrics, spendCallbackReasons } from "../observability/metrics.js";
import type { ClockPort } from "../ports/clock.js";
import type { IdempotencyPort } from "../ports/idempotency.js";
import type { AuditPort } from "../ports/services.js";
import type { SessionStorePort } from "../ports/session-store.js";
import type { ResolvedTenant } from "../ports/tenant-resolver.js";
import type { UsageTriggerLookupPort } from "../ports/usage-triggers.js";
import type { TenantContext } from "../tenancy/context.js";
import { badRequest, bodyFields, forbidden, unavailable, verifyTwilioRequest, type HttpResult, type TwilioRequest, type VerifyDependencies } from "./verify.js";
export const USAGE_TRIGGER_PATH = "/twilio/usage-trigger";
/** Decision 0025 values, owner approved 2026-12-31. */
export const UNSIGNED_MAX_AGE_MS = 15 * 60_000;
export const UNSIGNED_CONFIRMS_PER_TENANT_HOUR = 10;
/** A fire time this far ahead of our clock is still accepted (clock difference). */
const FUTURE_SKEW_MS = 60_000;
const CONFIRMS_KEY = "usage_trigger_confirms";
const accountSidPattern = /^AC[0-9a-fA-F]{32}$/;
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
type Firing = z.infer<typeof callbackSchema>;
/** Confirmation of unsigned callbacks with Twilio (decision 0025). Without it, an unsigned callback is 403. */
export interface UsageTriggerConfirmation {
  readonly triggers: UsageTriggerLookupPort;
  readonly sessions: SessionStorePort;
  readonly clock: ClockPort;
}
export interface UsageTriggerDependencies extends VerifyDependencies {
  readonly audit: AuditPort;
  readonly idempotency: IdempotencyPort;
  readonly logger: Logger;
  readonly metrics?: CallMetrics;
  readonly confirm?: UsageTriggerConfirmation;
}
const ok: HttpResult = { status: 200, contentType: "text/plain", body: "" };
type RejectReason = (typeof spendCallbackReasons)[number];
export function createUsageTriggerRoute(deps: UsageTriggerDependencies): (request: TwilioRequest) => Promise<HttpResult> {
  const rejected = (log: Logger, reason: RejectReason, tenantRef?: string): void => {
    log.warn("spend.callback_rejected", { reason_code: reason, ...(tenantRef === undefined ? {} : { tenant_ref: tenantRef }) });
    deps.metrics?.spendCallbackRejected(tenantRef, reason);
  };
  const record = async (log: Logger, context: TenantContext, fired: Firing, key: string, verification: "signature" | "rest_fetch"): Promise<HttpResult> => {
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
            verification,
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

  const confirmUnsigned = async (log: Logger, confirm: UsageTriggerConfirmation, request: TwilioRequest): Promise<HttpResult> => {
    const fields = bodyFields(request.body);
    const accountSid = fields?.["AccountSid"];
    if (fields === undefined || typeof accountSid !== "string" || !accountSidPattern.test(accountSid) || deps.unknownAccounts?.has(accountSid) === true) {
      rejected(log, "unconfirmed");
      return forbidden;
    }
    let tenant: ResolvedTenant;
    try {
      tenant = await deps.tenants.resolveByAccountSid(accountSid, deps.ids.newId());
    } catch (error) {
      if (error instanceof TenantUnresolvedError) {
        deps.unknownAccounts?.remember(accountSid);
        rejected(log, "unconfirmed");
        return forbidden;
      }
      log.error("ingress.request_unavailable", { http_status: 503, ...errorFields(error) });
      return unavailable;
    }
    const context = tenant.context;
    const parsed = callbackSchema.safeParse(fields);
    if (!parsed.success) {
      log.warn("spend.alert_rejected", { http_status: 400, tenant_ref: context.tenantRef });
      return badRequest;
    }
    const fired = parsed.data;
    if (tenant.config.region !== "US") {
      rejected(log, "region_unsupported", context.tenantRef);
      return forbidden;
    }
    let lookups: number;
    try {
      lookups = await confirm.sessions.incrementCounter(context, CONFIRMS_KEY, 3600);
    } catch (error) {
      log.error("spend.confirm_unavailable", { tenant_ref: context.tenantRef, http_status: 503, ...errorFields(error) });
      return unavailable;
    }
    if (lookups > UNSIGNED_CONFIRMS_PER_TENANT_HOUR) {
      rejected(log, "confirm_limited", context.tenantRef);
      return forbidden;
    }
    let trigger;
    try {
      trigger = await confirm.triggers.fetch(tenant, fired.UsageTriggerSid);
    } catch (error) {
      log.error("spend.confirm_unavailable", { tenant_ref: context.tenantRef, http_status: 503, ...errorFields(error) });
      return unavailable;
    }
    const now = confirm.clock.now().getTime();
    const firedAt = trigger?.dateFired?.getTime();
    const matches =
      trigger !== undefined &&
      firedAt !== undefined &&
      trigger.accountSid === tenant.config.twilio_account_sid &&
      trigger.usageCategory === fired.UsageCategory &&
      trigger.triggerBy === fired.TriggerBy &&
      Number(trigger.triggerValue) === Number(fired.TriggerValue) &&
      firedAt <= now + FUTURE_SKEW_MS &&
      now - firedAt <= UNSIGNED_MAX_AGE_MS;
    if (!matches || firedAt === undefined) {
      rejected(log, "unconfirmed", context.tenantRef);
      return forbidden;
    }
    const key = createHash("sha256").update(`usage-trigger-fired:${fired.UsageTriggerSid}:${new Date(firedAt).toISOString()}`).digest("hex");
    return await record(log, context, fired, key, "rest_fetch");
  };

  return async (request) => {
    const log = deps.logger.child({ fields: { route: USAGE_TRIGGER_PATH } });
    if (request.signature === undefined) {
      rejected(log, "missing_signature");
      if (deps.confirm === undefined) return forbidden;
      return await confirmUnsigned(log, deps.confirm, request);
    }
    const verified = await verifyTwilioRequest(deps, request, log);
    if (!verified.ok) {
      if (verified.result.status === 403) rejected(log, "bad_signature");
      return verified.result;
    }
    const parsed = callbackSchema.safeParse(verified.fields);
    if (!parsed.success) {
      log.warn("spend.alert_rejected", { http_status: 400, tenant_ref: verified.tenant.context.tenantRef });
      return badRequest;
    }
    const key = createHash("sha256").update(`usage-trigger:${parsed.data.IdempotencyToken}`).digest("hex");
    return await record(log, verified.tenant.context, parsed.data, key, "signature");
  };
}
