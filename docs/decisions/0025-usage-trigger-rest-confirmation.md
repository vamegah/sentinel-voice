# 0025 Confirming unsigned spend alarm callbacks with Twilio (threat-model F-09)

Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 (chose option 2, then "approved" for the values below). Amends decision 0021 "B. Verification".

## Context
The spend alarm (decision 0021) receives Twilio UsageTrigger callbacks on `POST /twilio/usage-trigger` and verified them like every Twilio webhook. Twilio's docs, read again 2026-12-29 (INT-47), say in general that "Twilio signs webhooks and sends the signature in the `X-Twilio-Signature` HTTP header" (webhooks FAQ and security guide), and the UsageTrigger reference calls a UsageTrigger "a webhook", but no page states that this callback is signed. If it is not, every real firing would get 403 and the alarm would never fire, with no signal (F-09).

## Decision
- **A. Signed callbacks:** unchanged. A wrong signature is 403, logged as `spend.callback_rejected` with `bad_signature` and counted in `sv_spend_callback_rejected_total`; no lookup.
- **B. Unsigned callbacks:** logged and counted as `missing_signature`, then confirmed with Twilio's REST API: `GET /2010-04-01/Accounts/{AccountSid}/Usage/Triggers/{Sid}.json` with the tenant's API key (twilio SDK 5.13.1, `src/adapters/twilio/usage-triggers.ts`). Recorded only if the trigger belongs to the tenant's account, its category, trigger field and trigger value (compared as numbers) match the callback, and `date_fired` is at most 15 minutes old and at most 1 minute ahead of our clock. Otherwise 403 with `unconfirmed`.
- **C. Limits:** at most 10 lookups per tenant per hour (session store counter); beyond that 403 with `confirm_limited`. Lookup timeout 5 s; Twilio not answering is 503 so Twilio retries. US tenants only (us1); other regions get 403 with `region_unsupported` because regional REST credentials are not verified (D-07). The F-08 per-address limit applies to every refusal.
- **D. Once per firing:** a confirmed callback uses the idempotency key SHA-256 of the trigger SID and the fetched fire time, so copies with another `IdempotencyToken` add nothing. The audit record gains `verification`: `signature` or `rest_fetch`.
- **E. Unchanged from 0021:** alert only, never blocks calls; no Twilio identifiers stored or logged.

## Consequences
- The alarm should work whether or not Twilio signs the callback. A forged unsigned request costs at most 10 REST calls per tenant per hour and cannot create an alert unless a real trigger fired within 15 minutes with those exact values.
- `sv_spend_callback_rejected_total{reason_code="missing_signature"}` going up on real firings shows that Twilio does not sign them.
- The ingress contract no longer requires `X-Twilio-Signature` on this one operation.

## Alternatives considered
- Signal only, no confirmation (option 1): a broken alarm becomes visible but still never fires.
- Documentation only (option 3): no change to the silent failure.
- Accepting unsigned callbacks without confirmation: anyone could raise false alerts.

## Not verified
- Any live firing or live REST fetch; the format of `trigger_value` and `date_fired` from the live API; regional (EU, APAC) REST access.
