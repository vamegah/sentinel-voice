# Operations: running SentinelVoice locally for live calls (M2)

Setup per decision 0005: the service runs on your machine with the local Docker PostgreSQL, behind a Cloudflare Quick Tunnel, on the main Twilio account, with OpenRouter for the model and the local ticket receiver. One instance only: call state and limits are in memory until a shared store is chosen (OQ-34). No credential belongs in this file, the repository, a log, a screenshot or a chat.

Status: the steps up to "Start the service" are tested offline. The live steps (tunnel, Twilio number, a real call) are not done yet; Twilio does not offer Conversation Relay on trial accounts, so they wait for the account upgrade (OQ-28).

## 1. One-time setup

1. Install Node 22.13.0 or later and Docker Desktop, then in the repository: `npm ci` and `npm run build`.
2. Start the database: `npm run db:up` (PostgreSQL 17 on 127.0.0.1:55432, decision 0003).
3. Copy `.env.example` to `.env.local` (git ignores it) and fill in:
   - Twilio, from the Console: `SENTINEL_DEMO_ACCOUNT_SID`, `SENTINEL_SECRET_DEMO_TWILIO_AUTH_TOKEN`, and an API key you create under Account, then API keys and tokens (`SENTINEL_SECRET_DEMO_TWILIO_API_KEY` is the key SID, `SENTINEL_SECRET_DEMO_TWILIO_API_SECRET` its secret).
   - `SENTINEL_SECRET_DEMO_LLM`: your OpenRouter key. `SENTINEL_DEMO_LLM_MODEL`: the model name, for example `openai/gpt-4o-mini`.
   - `SENTINEL_DEMO_EMPLOYEE_ID`: a synthetic 4-digit ID for test calls. Never a real employee's ID.
   - `SENTINEL_SECRET_DEMO_EMPLOYEE_ID_KEY` and `SENTINEL_SECRET_DEMO_TICKET_KEY`: two different random strings, each generated with the PowerShell line in `.env.example`.
   - `SENTINEL_DEMO_ON_CALL_NUMBER`: your own phone, for escalation tests.
   - `DATABASE_URL=postgresql://sentinel_app@127.0.0.1:55432/sentinelvoice_dev` (the service role, which row-level security binds).
   - `SENTINEL_DEMO_PHONE_NUMBER` after step 3 of section 2.

## 2. Each session

1. Start the tunnel in its own terminal: `cloudflared tunnel --url http://localhost:8000`. It prints an `https://<name>.trycloudflare.com` address. The address changes every time the tunnel starts ([Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), read 2026-12-26). Anyone with the address can reach the service; every request still needs a valid Twilio signature.
2. Put that address in `.env.local` as `SENTINEL_PUBLIC_BASE_URL` (no trailing path). Signatures are checked against it, so it must match exactly.
3. Twilio Console: on the demo number, set "A call comes in" to Webhook, `https://<name>.trycloudflare.com/twiml`, HTTP POST. (Console wording UNVERIFIED until T-030; see the number's Voice configuration page.)
4. Seed or refresh the demo tenant: `npm run seed:demo`. It prints the line to set as `SENTINEL_TENANT_SECRET_PREFIXES`; add it to `.env.local` once. Run it again after updating to T-046 or later: it writes `cross_region_opt_in: true` for the demo tenant, without which the residency guard rejects every call (M3 gate finding G-6).
5. Start the ticket receiver in its own terminal: `npm run tickets:local` (http://127.0.0.1:8787/tickets; it prints one line per ticket with reference, severity and report ID).
6. Start the service: `npm run start:local`. It listens on 127.0.0.1:8000 and stops on Ctrl+C.
7. Call the number. After the call, check the audit chain: `npm run audit:verify` with `SENTINEL_OWNER_DATABASE_URL` and `SENTINEL_SERVICE_DATABASE_URL` set to the owner and service-role URLs.

## Ticket webhook protocol

The webhook ticketing adapter (`src/adapters/ticketing/webhook.ts`) sends `POST` with the body defined by `contracts/schemas/ticket-webhook.schema.json` and these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `Idempotency-Key` | the body's `idempotency_key`; a receiver answers a repeat with the same reference |
| `X-Sentinel-Signature` | `sha256=` and the hex HMAC-SHA256 of the exact body bytes, keyed with the tenant's ticket key |

The receiver answers 2xx with `{"reference": "..."}`, where the reference uses A to Z, 0 to 9 and `-`, 4 to 32 characters. The reference is read back to the caller.

## Limits on the demo number

Per caller number: 5 calls per hour. Per tenant: 3 calls at once. Per call: 5 minutes (D-14; `SENTINEL_CALLER_CALLS_PER_HOUR`, `SENTINEL_MAX_CONCURRENT_CALLS`, `SENTINEL_MAX_CALL_SECONDS`). A refused call gets `<Reject reason="busy"/>`, which Twilio does not answer or bill. Withheld caller IDs share one hourly bucket.

## Retention and personal-data deletion (T-044)
The service purges expired data once an hour (decision 0007). To run a pass by hand, or delete one person's personal data, build first (`npm run build`) and set `SENTINEL_SERVICE_DATABASE_URL` to the `sentinel_app` connection:
- `npm run retention:run` deletes each tenant's expired data and audits a `retention_run` per tenant. Exit 0, or 1 if a tenant failed.
- `npm run privacy:delete -- --tenant <tenant token> --token <person token> --actor <admin token>` deletes that person's display name and phone number, employee row and redacted transcripts, and audits `personal_data_deleted` with the actor. The actor is recorded as a Tenant Admin and not otherwise checked here, because whoever runs it already holds database credentials. Reports and the audit log keep the token only.
Both print tokens and counts only. This tool does not show that any legal deletion duty is met.
## Sealed audit export (T-045)
Off unless a bucket is set (decision 0008). Not yet run against a real bucket, so no segment has been shown to be immutable. To use it:
- Create an S3 general purpose bucket with versioning and Object Lock enabled (GOVERNANCE, 1 day, for demo and dev), public access blocked and default encryption on. Give the service identity only `s3:PutObject`, `s3:GetObject` (HeadObject), `s3:GetObjectRetention`, `s3:GetBucketVersioning` and `s3:GetBucketObjectLockConfiguration` on that bucket.
- Set `SENTINEL_AUDIT_SEAL_US=<AWS region>:<bucket>` and optionally `SENTINEL_AUDIT_SEAL_ACCOUNT_ID`. AWS credentials come from the standard AWS chain (for example `AWS_PROFILE`), never from `.env.local` values in the repository.
- The service seals every 10 minutes. By hand: `npm run audit:seal`, or `npm run audit:seal -- --tenant <tenant token> --partial` to seal the remaining records now. It prints how many segments are `lock_verified`; only those may be called immutable (D-06).
## Data residency guard (T-046)
`SENTINEL_DEPLOYMENT_REGION` (default US) states where this deployment runs (decision 0009). A call is rejected with the unbilled busy `<Reject>` when the deployment region or the tenant's LLM endpoint region differs from the tenant's region, unless the tenant has `cross_region_opt_in: true`. OpenRouter states no processing region, so the demo tenant opts in; the demo makes no residency claim. An OpenAI tenant can set `llm.regional_endpoint: true` to use its region's OpenAI domain, which needs a key from an OpenAI project created in that region.
## Secrets in AWS Secrets Manager (T-047)
Optional; the demo keeps `SENTINEL_SECRETS_BACKEND=env` (decision 0010). Not yet run against a real account. With `SENTINEL_SECRETS_BACKEND=aws`, set `SENTINEL_SECRETS_AWS_US` (and `_EU` or `_APAC` for tenants there) to an AWS region. A reference `secret:demo/llm` reads the secret named `sentinelvoice/demo/llm` (prefix `SENTINEL_SECRETS_NAME_PREFIX`), which must hold one plain-text value. Each tenant still reads only its own prefix (`SENTINEL_TENANT_SECRET_PREFIXES`). Give the service identity only `secretsmanager:GetSecretValue` on `sentinelvoice/*`. Secret names appear in AWS CloudTrail, so keep personal data out of them. Values are cached for 5 minutes, so a rotated secret takes effect within 5 minutes.
## Admin API (T-050)
The service also starts the admin API on `127.0.0.1:${SENTINEL_ADMIN_PORT}` (default 8001) under `/admin/api/v1` (contract `contracts/openapi/admin.json`, decisions 0011 and 0012). Every route needs a session cookie from the SSO sign-in, which comes with T-051; until then no one can sign in, by design. Sessions last at most 8 hours and end after 30 idle minutes.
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
In any video or screenshot, label the identity provider as SIMULATED.
## Not ready yet

- Responder notices (T-041) are stored for the dashboard and sent to the local receiver's `/notices` path (`SENTINEL_SECRET_DEMO_NOTICE_URL`; add it to an existing `.env.local`). Nothing reaches a phone except the `<Dial>` itself (T-040). The dashboard is M4.
- No timer turns a silent caller into silence events yet.
- UNVERIFIED until the first live call (T-033): whether a Quick Tunnel carries the Conversation Relay WebSocket. Host headers do not matter: every route checks signatures against `SENTINEL_PUBLIC_BASE_URL` (the service overrides the forwarded host and protocol on each request).
