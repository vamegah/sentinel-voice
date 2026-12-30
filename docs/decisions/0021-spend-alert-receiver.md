# 0021 Spend alarm receiver (T-071 part, R-04)
Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 ("I approve the design in item 4, including the new idempotency scope and alert only, never block").
## Context
Decision 0020 D provisions a daily Twilio usage trigger whose `callback_url` is `spend_alert_url`, and noted that no route handled it. The contest rules require the judge number to work without restriction until 2027-02-16, so spend protection must never block judges (rule 50, D-14). Twilio documents the callback parameters, at-most-once firing per interval, repeated deliveries and three retries after a 5xx (INT-47).
## Decision
- **A. Route:** `POST /twilio/usage-trigger` on the voice ingress server (contract `usageTriggerFired` in `contracts/openapi/ingress.json`), registered only when the service supplies the audit and idempotency stores (`src/server/service.ts` does).
- **B. Verification:** the same as every Twilio request (`src/ingress/verify.ts`): Account SID shape, tenant from the Account SID, the tenant's auth token, `X-Twilio-Signature` over the configured public URL. An unknown account gets the same 403 as a bad signature. Then the documented parameters are parsed; anything malformed is 400.
- **C. Once per firing:** idempotency scope `usage_trigger` (new; the database only checks the scope's shape, so no migration), key = SHA-256 of `IdempotencyToken`. Inside: audit `spend_alert` (new audit event type, no call ID, actor `system`, payload: usage category, trigger field, trigger value, current value, recurrence) and `sv_spend_alerts_total{reason_code=<trigger_by>}`. Every delivery is logged as `spend.alert` or `spend.alert_repeat`. If recording fails the route answers 503, so Twilio retries.
- **D. Alert only:** nothing in the route reads or changes admission limits, sessions or calls. Prometheus rule `SentinelVoiceSpendTriggerFired` (critical) fires on any firing in the last hour. Lowering caps is a manual decision by the owner.
- **E. No Twilio identifiers stored:** the UsageTrigger SID, the Account SID, `UsageRecordUri` and the token itself are not written to the audit record, logs or metrics (rule 50).
## Consequences
- `spend_alert_url` in `infra/` can point at `<SENTINEL_PUBLIC_BASE_URL>/twilio/usage-trigger`.
- Tests: `tests/ingress/usage-trigger.test.ts` (signature rejection, cross-tenant token, repeat firing, 503 then retry, malformed parameters, no identifiers stored, no session change, contract schema).
## Alternatives considered
- Blocking or throttling calls when the trigger fires: rejected by the owner; it could block judges.
- Dedupe through the audit event key only: the audit write is idempotent, but the counter and log would double on repeats.
- A separate route on the admin server: the admin server is not public to Twilio.
## Not verified
- A live firing: that Twilio signs this callback, and the exact value format of `TriggerValue` and `CurrentValue` (INT-47).
