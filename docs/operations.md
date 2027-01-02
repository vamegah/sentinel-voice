# Operations guide

How to run, check and operate SentinelVoice (T-063). Updated 2026-12-29. No credential belongs in this file, the repository, a log, a screenshot or a chat.

Status: everything here is tested offline (fakes, local servers, local PostgreSQL). **No live call has been made yet.** The live steps (tunnel, Twilio number, a real call) wait for the Twilio account upgrade and spend approval (R-01). Anything marked UNVERIFIED has not been tried against the real service.

## 0. What runs where

One Node process (`npm run start:local`, or `npm start` with the environment set) runs, by default (`SENTINEL_SERVICE_ROLE=all`):

| Part | Address | Notes |
|---|---|---|
| Voice server (Agent Connect, Conversation Relay WebSocket, Twilio webhooks) | `127.0.0.1:8000` (`SENTINEL_HOST`, `SENTINEL_PORT`) | Public only through a tunnel or host; every Twilio request is checked against `SENTINEL_PUBLIC_BASE_URL` |
| Admin API and dashboard | `127.0.0.1:8001` (`SENTINEL_ADMIN_PORT`) | `/admin/api/v1` and `/admin/` |
| Background jobs | in process (`SENTINEL_JOBS=loop`) | ticket retry, hourly retention, audit sealing (if configured), session purge |
| Prometheus scrape endpoint | `127.0.0.1:<SENTINEL_METRICS_PORT>/metrics` | Off unless the port is set; loopback only |
| Trace export | OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT` | Off unless an endpoint is set |

PostgreSQL holds all tenant data. Call state is in memory by default (`SENTINEL_SESSION_STORE=memory`), so run one instance only, or set `SENTINEL_SESSION_STORE=postgres` (decision 0016). Every setting is listed in `.env.example`; the service refuses to start with a list of the failing settings if one is missing or invalid.

## 1. One-time setup

1. Install Node 22.13.0 or later and Docker Desktop, then in the repository: `npm ci` and `npm run build`.
2. Start the database: `npm run db:up` (PostgreSQL 17 on 127.0.0.1:55432, decision 0003).
3. Copy `.env.example` to `.env.local` (git ignores it) and fill in:
   - Twilio, from the Console: `SENTINEL_DEMO_ACCOUNT_SID`, `SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN`, and an API key you create under Account, then API keys and tokens (`SENTINEL_SECRET_DEMO_TWILIO_API_KEY` is the key SID, `SENTINEL_SECRET_DEMO_TWILIO_API_SECRET` its secret).
   - `SENTINEL_SECRET_DEMO_LLM`: your OpenRouter key. `SENTINEL_DEMO_LLM_MODEL`: the model name, for example `openai/gpt-4o-mini`.
   - `SENTINEL_DEMO_EMPLOYEE_ID`: a synthetic 4-digit ID for test calls. Never a real employee's ID.
   - `SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY` and `SENTINEL_SECRET_DEMO_TICKET_KEY`: two different random strings, each generated with the PowerShell line in `.env.example`.
   - `SENTINEL_DEMO_ON_CALL_NUMBER`: your own phone in E.164 form (with `+` and country code), for escalation tests.
   - `DATABASE_URL=postgresql://sentinel_app@127.0.0.1:55432/sentinelvoice_dev` (the service role, which row-level security binds).
   - `SENTINEL_DEMO_PHONE_NUMBER` after step 3 of section 2.

## 2. Each session

1. Start the tunnel in its own terminal: `cloudflared tunnel --url http://localhost:8000`. It prints an `https://<name>.trycloudflare.com` address. The address changes every time the tunnel starts ([Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), read 2026-12-26). Anyone with the address can reach the service; every request still needs a valid Twilio signature.
2. Put that address in `.env.local` as `SENTINEL_PUBLIC_BASE_URL` (no trailing path). Signatures are checked against it, so it must match exactly.
3. Twilio Console: on the demo number, set "A call comes in" to Webhook, `https://<name>.trycloudflare.com/twiml`, HTTP POST. (Console wording UNVERIFIED until T-030; see the number's Voice configuration page.)
4. Seed or refresh the demo tenant: `npm run seed:demo`. It prints the line to set as `SENTINEL_TENANT_SECRET_PREFIXES`; add it to `.env.local` once. Run it again after updating to T-046 or later: it writes `cross_region_opt_in: true` for the demo tenant, without which the residency guard rejects every call (M3 gate finding G-6).
5. Start the ticket receiver in its own terminal: `npm run tickets:local` (http://127.0.0.1:8787/tickets; it prints one line per ticket with reference, severity and report ID).
6. Start the service: `npm run start:local`. It listens on 127.0.0.1:8000 and 8001 and stops on Ctrl+C.
7. Call the number. After the call, check the audit chain: `npm run audit:verify` with `SENTINEL_OWNER_DATABASE_URL` and `SENTINEL_SERVICE_DATABASE_URL` set to the owner and service-role URLs.

## 3. Checking that it works

| Check | How | Expected |
|---|---|---|
| Code | `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` | exit 0; `npm test` needs no network or credentials |
| Database | `npm run db:up`, set `SENTINEL_TEST_DATABASE_URL` (see README), `npm run test:db` | exit 0 |
| Release gate | `.kiro/hooks/scripts/validate-release.ps1` | "Gates passed: 14". Run it without `SENTINEL_TEST_DATABASE_URL` and run `npm run test:db` separately: with the variable set, the gate's `npm test` runs the database suites in parallel with 5 s and 10 s timeouts, and they time out under load (seen 2026-12-29; `test:db` runs them one file at a time with 30 s timeouts) |
| Audit chain | `npm run audit:verify` | every tenant valid. Each `OK` line shows `unsealed=N`: the newest N records no sealed segment covers yet, whose removal would not be detected. `BROKEN ... reason=sealed_record_missing` means records a segment covers are gone (the newest records, or the whole chain, were removed; threat-model F-06) |
| Ticket delivery | `tickets:local` output, or the dashboard Tickets page | one line per report |
| Alert rules | `docker run --rm -v "${PWD}\ops:/ops" --entrypoint promtool prom/prometheus:v3.17.0@sha256:a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c check rules /ops/alerts.yml` | "SUCCESS: 6 rules found" |

## Ticket webhook protocol

The webhook ticketing adapter (`src/adapters/ticketing/webhook.ts`) sends `POST` with the body defined by `contracts/schemas/ticket-webhook.schema.json` and these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `Idempotency-Key` | the body's `idempotency_key`; a receiver answers a repeat with the same reference |
| `X-Sentinel-Signature` | `sha256=` and the hex HMAC-SHA256 of the exact body bytes, keyed with the tenant's ticket key |

The receiver answers 2xx with `{"reference": "..."}`, where the reference uses A to Z, 0 to 9 and `-`, 4 to 32 characters. The reference is read back to the caller.

## Ticket retries (T-042)
A call makes one delivery attempt. A failed ticket is stored as `retrying` and the background worker sends it again with the same idempotency key after 30 s, 2 min, 8 min, 32 min and 1 h; after the sixth attempt it is `dead`, audited as `ticket_failed`, and the on-call responder is alerted for S1 and S2. The audit record (and the alert) is written before the ticket's status changes, so a database hiccup leaves the ticket for a later run rather than without a record (T-062, `docs/failure-injection.md`). Known gap: a ticket stored as `pending` whose first send never happened (process crash at that moment) is not retried (F-21).

## Limits on the demo number

Per caller number: 5 calls per hour. Per tenant: 3 calls at once and 60 answered calls per hour. Per call: 5 minutes (D-14 and threat-model F-04; `SENTINEL_CALLER_CALLS_PER_HOUR`, `SENTINEL_MAX_CONCURRENT_CALLS`, `SENTINEL_TENANT_CALLS_PER_HOUR`, `SENTINEL_MAX_CALL_SECONDS`; 280 s on Vercel Hobby, decision 0016 F). Calls refused at capacity do not count toward the 60. Hourly counters reset on the clock hour. Employee ID checks: after 30 IDs not found in one tenant within a clock hour (`SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR`), the tenant's ID checks stop for one hour from that point; callers hear the normal "could not verify" prompt and are cut off after 3 tries, and the attempts do not lock their IDs. Watch for log `auth.tenant_throttle_started` and metric `sv_auth_failures_total{reason_code="tenant_throttled"}`, and `sv_calls_rejected_total{reason_code="tenant_rate_limited"}` for the call cap. Someone entering many wrong IDs can therefore block the demo tenant for an hour (owner accepted this trade-off 2026-12-31). Rejected calls are audited as `call_rejected` once per caller and reason per clock hour and at most 120 times per tenant per hour (F-05); a record with `audit_cap_reached: true` means later rejections that hour are only in the log (`abuse.call_rejected`) and in `sv_calls_rejected_total`. A refused call gets `<Reject reason="busy"/>`, which Twilio does not answer or bill. Withheld caller IDs share one hourly bucket. These limits must never block judges: raise them rather than lower them if judges report busy signals.

Twilio routes (F-08): a client address with 20 refused requests (400 or 403) in a clock minute gets 429 on `/twiml`, `/ws` and the callback routes until the minute ends; log `ingress.ip_limited` (no address logged). Twilio's signed requests never count. An Account SID that matches no tenant is refused without a database lookup for 60 s, so a newly added tenant can be refused on the callback routes for up to a minute. The address comes from Caddy's X-Forwarded-For (INT-52); if a CDN is ever put in front of Caddy, set Caddy `trusted_proxies` first, or every client shares one address.
## Spend alarm (T-071 part, decision 0021)
The service accepts Twilio UsageTrigger callbacks at `POST <SENTINEL_PUBLIC_BASE_URL>/twilio/usage-trigger`. It checks the Twilio signature, records each firing once (audit event `spend_alert`, metric `sv_spend_alerts_total`, log `spend.alert`) and answers 200. **It never limits or blocks calls.** A callback without a signature is confirmed with Twilio's REST API before it is recorded (decision 0025: US tenants, fired within 15 minutes, at most 10 lookups per tenant per hour); refusals are logged as `spend.callback_rejected` and counted in `sv_spend_callback_rejected_total` by reason. When it fires, review usage in the Twilio Console and decide by hand. Creating the trigger itself is still to do (R-04): either in the Console or with `infra/` (`spend_alert_url`, `daily_spend_limit_usd`). Whether Twilio signs this callback is UNVERIFIED until a live firing (INT-47); if real firings get 403, that is the cause.

## Retention and personal-data deletion (T-044)
The service purges expired data once an hour (decision 0007): reports, tickets, notices and calls after `retention.reports_days` (default 2555 days), redacted transcripts after their expiry (default 90 days), and idempotency keys (decision 0022: ticket keys with their ticket, other keys after the report period). To run a pass by hand, or delete one person's personal data, build first (`npm run build`) and set `SENTINEL_SERVICE_DATABASE_URL` to the `sentinel_app` connection:
- `npm run retention:run` deletes each tenant's expired data and audits a `retention_run` per tenant. Exit 0, or 1 if a tenant failed.
- `npm run privacy:delete -- --tenant <tenant token> --token <person token> --actor <admin token>` deletes that person's display name and phone number, employee row and redacted transcripts, and audits `personal_data_deleted` with the actor. The actor is recorded as a Tenant Admin and not otherwise checked here, because whoever runs it already holds database credentials. Reports and the audit log keep the token only. The dashboard offers the same deletion to a signed-in Tenant Admin.
Both print tokens and counts only. This tool does not show that any legal deletion duty is met.
## Sealed audit export (T-045)
Off unless a bucket is set (decision 0008). Not yet run against a real bucket, so no segment has been shown to be immutable. To use it:
- Create an S3 general purpose bucket with versioning and Object Lock enabled (GOVERNANCE, 1 day, for demo and dev), public access blocked and default encryption on, or use `infra/s3.tf` (never applied yet). Give the service identity only `s3:PutObject`, `s3:GetObject` (HeadObject), `s3:GetObjectRetention`, `s3:GetBucketVersioning` and `s3:GetBucketObjectLockConfiguration` on that bucket.
- Set `SENTINEL_AUDIT_SEAL_US=<AWS region>:<bucket>` and optionally `SENTINEL_AUDIT_SEAL_ACCOUNT_ID`. AWS credentials come from the standard AWS chain (for example `AWS_PROFILE`), never from `.env.local` values in the repository.
- The service seals every 10 minutes. By hand: `npm run audit:seal`, or `npm run audit:seal -- --tenant <tenant token> --partial` to seal the remaining records now. It prints how many segments are `lock_verified`; only those may be called immutable (D-06).
## Secrets in AWS Secrets Manager (T-047)
Optional; the demo keeps `SENTINEL_SECRETS_BACKEND=env` (decision 0010). Not yet run against a real account. With `SENTINEL_SECRETS_BACKEND=aws`, set `SENTINEL_SECRETS_AWS_US` (and `_EU` or `_APAC` for tenants there) to an AWS region. A reference `secret:demo/llm` reads the secret named `sentinelvoice/demo/llm` (prefix `SENTINEL_SECRETS_NAME_PREFIX`), which must hold one plain-text value. Each tenant still reads only its own prefix (`SENTINEL_TENANT_SECRET_PREFIXES`). Give the service identity only `secretsmanager:GetSecretValue` on `sentinelvoice/*`. Secret names appear in AWS CloudTrail, so keep personal data out of them. Values are cached for 5 minutes, so a rotated secret takes effect within 5 minutes.
## Admin API (T-050)
The admin API listens on `127.0.0.1:${SENTINEL_ADMIN_PORT}` (default 8001) under `/admin/api/v1` (contract `contracts/openapi/admin.json`, decisions 0011 and 0012). Every route needs a session cookie from the SSO sign-in. Sessions last at most 8 hours and end after 30 idle minutes. Every request that changes something needs the `X-CSRF-Token` header from `GET /session`.
## Dashboard sign-in (T-051)
Tested with a fake OIDC issuer and synthetic SAML responses only; no real identity provider has been connected (decision 0013).
- Set `SENTINEL_ADMIN_PUBLIC_URL` to the admin API's public origin and add an `sso` block to the tenant config: OIDC `issuer`, `client_id` and `client_secret_ref` (a `secret:` reference), or SAML `idp_entity_id`, `idp_sso_url` and `idp_cert` (the IdP's PEM signing certificate or public key).
- Register these with the IdP: OIDC redirect URI `<public origin>/admin/api/v1/sso/<tenant token>/oidc/callback`; SAML entity ID `<public origin>/admin/api/v1/sso/<tenant token>/saml` and assertion consumer service `<public origin>/admin/api/v1/sso/<tenant token>/saml/acs` (HTTP-POST). The IdP must sign the response and the assertion. IdP-initiated sign-in is not supported.
- Users start at `<public origin>/admin/api/v1/sso/<tenant token>/login` and are created on first sign-in with no roles. Make the first Tenant Admin with `npm run admin:grant -- --tenant <tenant token> --list`, then `--user <user token>`; it works only while the tenant has no Tenant Admin. Logout ends the dashboard session only, not the IdP session.
## Dashboard (T-052)
The dashboard is at `<admin origin>/admin/` (decision 0014). Run `npm run build` first; it compiles the browser scripts into `dist/web`. For a local demo without a real identity provider:
1. Set `SENTINEL_ADMIN_PUBLIC_URL=http://127.0.0.1:8001` and `SENTINEL_SECRET_DEMO_SSO` (a random string of 16 characters or more) in `.env.local`.
2. Start the SIMULATED identity provider in its own terminal: `npm run dev:idp`. Set `SENTINEL_DEMO_SSO_ISSUER` to the address it prints, then `npm run seed:demo` again.
3. Start the service, open `http://127.0.0.1:8001/admin/?tenant=<demo tenant token>` and sign in as a synthetic user.
4. That user has no roles yet: `npm run admin:grant -- --tenant <demo tenant token> --list`, then `--user <user token>` for the first Tenant Admin, who can give the other synthetic users their roles in the Users page.
Deleting a person's personal data (Users and roles, Danger zone) opens a dialog that asks for the person token twice; Delete stays off and nothing is sent unless both match. Saving a change to the on-call numbers or the cross-region opt-in asks for confirmation first. The local fake identity provider shows one card per synthetic user, labelled "SIMULATED, local only"; it sends no roles. In any video or screenshot, label the identity provider as SIMULATED. Views with ticket data were checked in a browser only without tickets so far (R-11); the enterprise redesign checked them with synthetic data rendered from the real view code.
Figures on the Dashboard, Tickets, Notices, Audit trail and Users pages, and the search and event-group filters, cover only the page the API returned (50 rows), and say so. The Tickets status and severity filters run on the server. Export dates are whole days in UTC, both ends included.
## Exports (T-056)
A Compliance Officer can export tickets or audit records as CSV or JSON from the dashboard (`POST /admin/api/v1/exports`, decision 0017). Fixed columns only, no transcripts or free text; at most 10,000 rows (more gives 422 `SV-EXPORT-001`; narrow the date range); every export is audited before the file is sent. CSV cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return are prefixed with an apostrophe.
## Metrics and alerts (T-054, decision 0019)
Set `SENTINEL_METRICS_PORT` (for example 9464) to expose `http://127.0.0.1:<port>/metrics`. It listens on loopback only; a Prometheus on the same host (or a sidecar) scrapes it. Metric names: `sv_turn_latency_seconds`, `sv_ticket_ack_delay_seconds`, `sv_tickets_total`, `sv_ticket_retries_total`, `sv_audit_write_failures_total`, `sv_active_calls`, `sv_calls_rejected_total`, `sv_auth_failures_total`, `sv_spend_alerts_total`. Labels hold codes and tenant tokens only. Alert rules are in `ops/alerts.yml`: p95 turn latency (SLO-1), ticket delivery failing, dead ticket, SLO-2 (99.5% acked within 5 minutes per 24 h), spend trigger fired, audit write failures. Thresholds are starting values, not tuned on real traffic. Not yet scraped by a real Prometheus.
## Tracing (T-053, decision 0018)
Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) to an OTLP/HTTP collector to export spans: one trace per call, per stored ticket's retries, and per admin request. Span attributes are an allowlist of codes and tokens; no caller words, phone numbers or URLs. Use an https endpoint or a loopback collector; plain http to another host sends spans unencrypted (F-18). Not yet exported to a real collector.
## Hosting on AWS EC2 (decision 0026)
One EC2 server runs the whole service behind Caddy (https and WebSockets) at `https://voice.aerobriefs.com` and `https://admin.aerobriefs.com`: the service, PostgreSQL on a separate encrypted disk, and the ticket receiver, deployed the same way as CrisisLine (decision 0026): the CloudFormation stack `sentinelvoice`, an image in ECR, settings in SSM Parameter Store, and `deploy/aws/server-deploy.sh` run through SSM Run Command, all from the gated GitHub Actions workflows `deploy` and `destroy` (no SSH). Steps: `docs/deploy-aws.md`. The containers were tested locally with Compose and synthetic data on 2026-12-29 and the server script offline on 2026-12-31; nothing created in AWS yet. The Vercel shape of decision 0016 is superseded; its PostgreSQL session store and cron mode stay available.
## Infrastructure as code (T-055, decision 0020)
`infra/` describes the audit seal bucket, the Secrets Manager containers and their IAM policies, and (off by default) the demo number's webhook and a daily spend trigger. Only `terraform validate` has run; plan and apply are PLANNED. See `infra/README.md` for the commands (pinned Terraform image) and the review findings F-14 and F-15 (IAM scope, local state) before any apply.
## Data residency limits (T-046, D-07)
What the service does: each tenant has a region (US, EU or APAC). At admission, a call is rejected (unbilled busy) when the deployment region (`SENTINEL_DEPLOYMENT_REGION`) or the tenant's LLM endpoint region differs from the tenant's region, unless the tenant set `cross_region_opt_in: true`. Sealed audit segments go only to the bucket configured for the tenant's region. With `llm.regional_endpoint: true`, an OpenAI tenant's requests go to that region's OpenAI domain.

What it does not establish, and is not claimed:
- **Twilio:** the app cannot see which Twilio region a tenant's account uses. Whether Conversation Relay, Agent Connect and their speech-to-text and text-to-speech providers keep data in a region is UNVERIFIED (INT-18).
- **LLM:** OpenRouter documents no processing region, so the demo tenant opts in to cross-region flow. OpenAI's regional endpoints need a key from a project created in that region; the app does not check this (INT-37).
- **Database and hosting:** PostgreSQL and the service run wherever they are deployed; the region setting is a statement by the operator, not checked by the app. On Vercel the function region and the Neon region are chosen in those consoles.
- **Ticketing, notifier, identity provider, trace collector:** systems the tenant or operator configures; not checked.
- Logs, metrics and traces carry tokens and codes only, but go wherever the operator sends them.

This is a configuration guard, not proof of residency, and no regulatory compliance is claimed (rule 00).
## Before going live (owner, Twilio and other providers)
From the contest Get Set Up page and Twilio's Anti-Fraud Developer's Guide (INT-51), for a number that stays public until 2027-02-16:
- Twilio account: two-factor login on; Voice geographic permissions allow the United States only (the handoff dial is the only outbound call; on-call numbers are already limited to +1 by the service, F-07); buy a local US number, not a toll-free one; create the daily usage trigger pointing at `/twilio/usage-trigger` (R-04, decision 0021; alert only). Then check the alarm once (F-09): create a second trigger with a low threshold (for example `TriggerBy=count`, `TriggerValue=+1` on the calls category), make one test call, and within a few minutes look for log `spend.alert`. If `spend.callback_rejected` with `missing_signature` comes first, Twilio does not sign these callbacks and the alarm relies on the REST confirmation (decision 0025); if it then shows `unconfirmed`, `confirm_limited` or `spend.confirm_unavailable`, the alarm does not work yet. Delete the test trigger afterwards. Optionally add a Twilio Alarm on webhook errors as a second signal (whether UsageTrigger failures reach it is UNVERIFIED).
- Promo code: requested by 2027-01-22 12:00 PT and redeemed before it expires on 2027-01-25 17:00 PT; usage beyond it is billed to the owner.
- Other providers are not covered by the promo code: set an AWS Budgets alert for the EC2 hosting (roughly $20 per month while it runs, decision 0026; not checked against current prices) and a credit limit on the LLM account (OpenRouter).

## Not ready yet
- No live call yet (R-01, R-03): the Twilio number, a live Conversation Relay session, the responder `<Dial>` and whisper (R-10) and Quick Tunnel support for the WebSocket are UNVERIFIED.
- Responder notices go to the local receiver's `/notices` path (`SENTINEL_SECRET_DEMO_NOTICE_URL`) and the dashboard; nothing reaches a phone except the `<Dial>` itself (T-040).
- Silence: the no-input timer re-prompts and ends an abandoned call (decision 0015); live timing UNVERIFIED.
- Open review findings that affect operations: F-04 (no tenant-wide cap on failed ID checks), F-07 (any number can be set as on-call; restrict Twilio geographic permissions for the demo account), F-09 (spend callback signature), F-16 (run a history secret scan before submission), F-21 (stuck `pending` tickets). See `docs/threat-model.md` section 8.
