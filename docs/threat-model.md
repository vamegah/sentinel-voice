# Threat Model (outline)

Status: OUTLINE, task T-006, 2026-12-24. Every control below is PLANNED; none is implemented or tested yet. Sources: `design.md` (Security and Privacy, Correctness Properties), the risk register R-01 to R-23 in `docs/discovery/spec-review.md` section 4, decisions D-nn in `docs/decisions/0001-product-decisions.md`, and evidence INT-nn in `docs/integration-evidence.md`. This document makes no claim of legal or regulatory compliance (rule 00). Task T-061 completes it with test evidence.

## 1. Scope
The SentinelVoice service as designed: telephony ingress (TAC server and Conversation Relay WebSocket), orchestrator, LLM adapter, identity check, ticketing adapters, audit store, admin API and dashboard, hosting on Vercel, PostgreSQL, the Redis-compatible session store, S3 sealed audit segments, and the public judge number. Out of scope: Twilio's and the LLM provider's own infrastructure, which are covered by their terms.

## 2. Assets
| Asset | Why it matters |
|---|---|
| Incident reports and tickets | Safety and compliance records; integrity and availability |
| Redacted transcripts | May still carry sensitive context; 90-day retention (D-05) |
| Personal data map (tokens to names, IDs, phone numbers) | Personal data; deletable on request (D-05) |
| Employee directory and hashed IDs | Caller authentication |
| Audit log and sealed segments | Tamper evidence for compliance review |
| Tenant configuration and secret references | Cross-tenant isolation and provider credentials |
| Twilio, LLM and ticketing credentials | Account takeover, toll fraud, data access |
| Twilio and LLM spend | Public number open until 2027-02-16 (contest H11) |

## 3. Actors
Legitimate: field worker, compliance officer, on-call responder, tenant admin, judges, the owner. Threat actors: anonymous callers, prank or abusive callers, toll-fraud operators, a caller trying to impersonate an employee, a dashboard user of one tenant trying to reach another tenant, a malicious or careless insider with repository access, a spoofed webhook sender, and an attacker who controls text the LLM reads (spoken prompt injection).

## 4. Trust boundaries and entry points
| Boundary | Entry points | Trusted after |
|---|---|---|
| Internet to service | `/twiml`, `/webhook`, Conversation Relay callback, `/ws` upgrade | Twilio signature verified against the exact public URL (INT-09) and tenant resolved from the Account SID (INT-03) |
| Service to LLM | Tool calls and responses | Never; output is schema-validated and the rules engine decides (D-02) |
| Service to ticketing systems | Outbound webhook, ServiceNow, JSM | Per-tenant credentials by vault reference |
| Dashboard users to admin API | Admin HTTP routes | SSO login mapped to a tenant and one role (D-12) |
| Service to storage | PostgreSQL, session store, S3 | Tenant context set per transaction; RLS on every tenant table |
| Repository and CI | Commits, workflows | Secret scan in the release check; no secrets in the repo |

## 5. Threats and planned controls (STRIDE)
| ID | Category | Threat | Planned control | Verification (planned) | Risk ref |
|---|---|---|---|---|---|
| TH-01 | Spoofing | Forged Twilio webhook or WebSocket upgrade | SDK signature validation on every HTTP route; reject before any state change; exact configured public URL behind Vercel | Property 12; T-031 signed-fixture tests | R-16 |
| TH-02 | Spoofing | Caller guesses or reuses an employee ID | DTMF preferred; 3 failures lock the ID 15 minutes; per-caller-number limits; every attempt audited with a tokenized ID; weakness documented | Property 11; T-023 | R-05 |
| TH-03 | Spoofing | Caller ID spoofing to bypass per-number limits | Limits also per tenant and global; concurrency cap | T-037 | R-15 |
| TH-04 | Tampering | Spoken prompt injection lowers severity or redirects a ticket | Rules engine is authoritative; strict tool schemas; model cannot set tenant, role, call ID or ticket target | Properties 1 and 10; injection corpus (T-024) | R-12, R-13 |
| TH-05 | Tampering | Audit records edited, deleted or reordered | Hash chain, insert-only database role, verifier, sealed S3 segments with Object Lock | Property 6; T-022, T-045 | R-11 |
| TH-06 | Tampering | Duplicate or replayed events create duplicate tickets | Event deduplication by call SID and event ID; ticket idempotency key | Property 5; T-021, T-042 | R-17 |
| TH-07 | Repudiation | A user denies an export, config change or escalation | Audit event for every call event, export, retention run and config change, with correlation ID | T-022, T-056 | R-11 |
| TH-08 | Information disclosure | Cross-tenant data access through the API or a query | Tenant from verified context only; repository functions require `TenantContext`; RLS as second layer; deny-by-default RBAC | Property 4; T-020, T-050 | R-01, R-02, R-04 |
| TH-09 | Information disclosure | Session state mixed up between tenants on shared instances or after reconnect | Session store keyed by tenant and call SID; reload state on every connect (D-16) | T-019a, T-004a spike | R-03 |
| TH-10 | Information disclosure | Personal data in logs, traces, `handoffData`, audit payloads or the video | Redacting logger, `no-console` lint rule, IDs only in handoff and audit, synthetic demo data | Properties 8 and 9; T-011 log scan | R-06, R-08 |
| TH-11 | Information disclosure | Data sent to Twilio services or SDK telemetry beyond what is needed | `TAC_ANALYTICS_DISABLED=true`; Conversation Memory unused (D-10) | T-033 spike | R-07 |
| TH-12 | Information disclosure | Secrets or Twilio identifiers committed to the public repo | Vault references; release check secret scan; `.gitignore` for env and key files | `validate-release.ps1` on every merge | R-20 |
| TH-13 | Information disclosure | Data leaves the tenant region without opt-in | Region guard; cross-region blocked without opt-in; claims limited to evidence (D-07) | T-046 | R-21 |
| TH-14 | Denial of service | Call floods or long calls exhaust capacity or budget | Per-caller and per-tenant limits, 3 concurrent calls and 5-minute cap on the demo number, Vercel Firewall rules, spend alarm (D-14) | T-037, T-071 | R-15 |
| TH-15 | Denial of service | Ticketing or LLM outage stalls calls | Timeouts, circuit breakers, retry then dead letter, DTMF or handoff fallback | Error Handling tests (T-042, T-062) | R-14 |
| TH-16 | Denial of service | WebSocket drop ends the call | `applicationReconnect`, state restore by call SID | T-062, INT-12 | R-18 |
| TH-17 | Elevation of privilege | Dashboard user acts beyond their role | RBAC matrix enforced on every admin route; SSO assertions validated | T-016, T-050, T-051 | R-04 |
| TH-18 | Elevation of privilege | Vulnerable or malicious dependency | Exact pins, ledger with license and scan date, `npm audit` at pin time | `check-dependency-pins.ps1`; T-001 | R-23 |
| TH-19 | Safety | Critical incident not escalated or handoff fails silently | Deterministic S1 escalation; `handoff_failed` path pages the responder and is audited | Properties 2 and 7; T-040 | R-14 |
| TH-20 | Compliance claim | Features described as "compliant" | Use "supports" wording; immutability claimed only when storage proves it (D-06) | Docs review at T-064 | R-22 |
| TH-21 | Elevation of privilege | The service role uses a `SECURITY DEFINER` function to read or delete another tenant's data (`list_tenants`, `purge_expired`, `delete_personal_data`; decisions 0006, 0007) | `purge_expired` and `delete_personal_data` refuse any tenant but the transaction's `app.tenant_id`, filter every statement by that tenant, take retention from stored config and the database clock, and never touch `audit_log`; `list_tenants` returns tenant configs (secret references only) and is used only by the background workers and operator scripts; `EXECUTE` revoked from `PUBLIC`; every SECURITY DEFINER function pins `search_path` to `public, pg_temp` (migration 0006 fixed `list_tenants` and `resolve_tenant_by_account_sid`, M3 gate G-11) | `tests/integration/retention.test.ts` (other tenant's ID and no tenant context refused; no direct DELETE or UPDATE for the service role), `tests/integration/definer-functions.test.ts` (a temporary `tenants` table is ignored), decision 0006 | M3 gate G-4 |
| TH-22 | Information disclosure | AWS credentials, secret names or values leak through the S3 export or Secrets Manager adapters (T-045, T-047) | Standard AWS credential chain only, nothing in the repository or config; expected bucket owner; every Secrets Manager failure mapped to one generic error with no cause; values cached in memory only; tenant path prefixes; secret names hold no personal data because CloudTrail logs them (INT-38) | `tests/adapters/vault-secrets.test.ts`, `tests/persistence/seal-s3.test.ts`; IAM least privilege not provisioned yet (T-055) | M3 gate G-4 |
| TH-23 | Repudiation | An operator deletes personal data under a made-up admin token with `npm run privacy:delete` (T-044) | Needs database credentials; the deletion and the stated actor are audited; the dashboard function (M4) takes the admin from a verified session instead | Documented in `docs/operations.md`; dashboard RBAC tests in M4 | M3 gate G-4 |
| TH-24 | Tampering | A sealed segment is replaced or deleted in S3 (T-045) | `If-None-Match` on upload, SHA-256 checksum, Object Lock read back before a segment is called immutable; GOVERNANCE mode in demo and dev can still be bypassed by an identity allowed to do so, so COMPLIANCE is a setting for production | `tests/persistence/seal.test.ts` (mocked); live bucket check not done (G-5) | M3 gate G-4 |
| TH-25 | Spoofing and elevation of privilege | A dashboard request uses a stolen, forged or stale session, a cross-site request, or a role it does not hold (T-050) | Opaque random session ID in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie; only its SHA-256 is stored; 8-hour absolute and 30-minute idle limits; `X-CSRF-Token` compared in constant time on every change; RBAC from `rbac.ts` on every route, deny by default; tenant from the session only; 404 for anything not visible; config changes only through `update_tenant_config` | `tests/integration/admin-api.test.ts` (every operation without a session, expired, without CSRF, per role, cross-tenant); the RBAC check removed makes the role tests fail | decisions 0011, 0012 |
| TH-26 | Spoofing | A forged or replayed SSO response signs someone in (T-051) | OIDC: PKCE, single-use state, nonce, ID token signature, issuer, audience and expiry; SAML: signed response and assertion from the tenant's key, issuer, audience, recipient, time window, single-use InResponseTo, one-time assertion ID; node-saml 5.2.0 and xml-crypto 6.4.0 include the 2025 signature-verification fixes; users start with no roles | `tests/integration/sso.test.ts` (invalid tokens and assertions, signature wrapping, comment injection, replay) | decision 0013 |
| TH-27 | Tampering and information disclosure | Caller words or other stored text run as script in a dashboard user's browser, or the page loads code from elsewhere (T-052) | Views build an allowlisted node tree turned into DOM with text nodes only; no innerHTML; links limited to in-app paths; pages served with `default-src 'self'`, no inline script or style, `frame-ancestors 'none'`; assets from a startup allowlist | `tests/admin/web-render.test.ts`, `tests/integration/dashboard.test.ts` | decision 0014 |

## 6. Privacy notes
- Consent prompt before any data capture; decline keeps only a minimal audit event (D-04).
- Raw audio is never stored by the application; transcripts are stored redacted for 90 days (D-04, D-05).
- Deletion requests remove `personal_data_map` rows; the audit chain stays valid because it holds tokens only (D-05).
- Judges' calls carry their phone numbers and voices; the same rules apply, and the demo tenant uses synthetic data only (rule 50).

## 7. Open threat-model items
- Whether TAC lets application code send the WebSocket `end` message and how the voice leg behaves after `<Connect action>` (D-01 spike).
- Signature validation of the WebSocket upgrade request (INT-09: per-route behavior UNVERIFIED).
- Vercel plan limits and per-instance behavior (INT-27, spike T-004a).
- Data location of Conversation Relay speech providers (INT-18).
- Abuse limit numbers beyond the demo defaults (OQ-22).
