# Design — APPROVED by owner 2026-12-23 (open items in section 13 remain)

Date: 2026-12-23. Derived from `requirements.md`, `docs/decisions/0001-product-decisions.md` (D-nn), `docs/contest-requirements.md`, `docs/integration-evidence.md` (INT-nn) and `docs/discovery/spec-review.md`. Anything not backed by evidence is marked UNVERIFIED and sits behind an interface with a labeled stub or fake. Unknowns are tracked in `docs/open-questions.md`.

Status vocabulary used below: PLANNED (not started), and later IMPLEMENTED, TESTED, MOCKED, SIMULATED as work lands. Everything in this document is currently PLANNED.

## 1. System context

Actors: Field Worker (phone), Compliance Officer, On-Call Responder (phone and dashboard), Tenant Admin (dashboard), Judges (phone). External systems: Twilio (Voice, Conversation Relay, Agent Connect SDK), one LLM provider (OpenAI first, D-08), ticketing systems (webhook live, ServiceNow and JSM mock-tested, D-09), PostgreSQL, S3, secrets vault, an OIDC/SAML identity provider for the dashboard, OpenTelemetry collector and Prometheus.

Trust boundaries: public internet to the Twilio webhooks and WebSocket (untrusted until signature verified, tenant resolved); service to LLM (output untrusted); service to ticketing (credentials per tenant); dashboard users (authenticated, RBAC).

## 2. Component boundaries (single deployable, modular monolith)

| Module | Responsibility | May depend on |
|---|---|---|
| `ingress` | TAC server routes, Twilio signature validation, tenant resolution (Account SID), call event normalization, Conversation Relay settings | `orchestrator` ports, `tenancy` |
| `orchestrator` | Per-call session, call state machine, timers, correlation IDs, tool dispatch, escalation execution | `domain`, ports |
| `domain` | Pure logic: slot schemas and validation, severity rules engine, escalation decision, RBAC policy, redaction patterns, retention rules. No I/O, clock or randomness | nothing external |
| `adapters` | Real and fake implementations of ports: Twilio, LLM, identity, ticketing, audit, secrets, clock, IDs, notifier | ports |
| `persistence` | Tenant-scoped repositories, migrations, RLS, idempotency store, hash-chained audit store, retention jobs, S3 sealed export | `tenancy` |
| `tenancy` | `TenantContext`, tenant config, region mapping | |
| `admin` | HTTP API and dashboard UI, SSO, RBAC enforcement, exports | `persistence`, `domain` |
| `observability` | Logging, OpenTelemetry, metrics, correlation propagation | |
| `abuse` | Rate limits, blocklist, concurrency and duration caps, spend alarm hook | `tenancy` |

Rules: `domain` imports nothing from other modules. Every repository function takes a `TenantContext`; there is no tenant-less data access. `ingress` and `admin` are the only modules that accept external input.

## 3. Call and session state machine

States: `Ringing`, `ConsentPending`, `Authenticating`, `Collecting`, `Confirming`, `Finalizing`, `Escalating`, and terminals `Completed`, `Escalated`, `AuthFailed`, `Declined`, `Abandoned`, `Failed`. Implemented as a table of `(state, event, guard) -> (state, effects)`; unlisted combinations throw `InvalidTransition`, which is logged with the correlation ID and moves the call to `Failed` with a safe spoken message.

| From | Event | Guard | To | Effects |
|---|---|---|---|---|
| Ringing | `call_connected` | tenant resolved, number not blocked, limits ok | ConsentPending | audit `call_start`, play consent prompt |
| Ringing | `call_connected` | otherwise | Failed | audit `call_rejected` |
| ConsentPending | `consent_ack` | | Authenticating | audit `consent` |
| ConsentPending | `consent_decline` or timeout x2 | | Declined | audit minimal event, end call |
| Authenticating | `id_input` | directory match | Collecting | audit `auth_ok` (tokenized ID) |
| Authenticating | `id_input` | no match, attempts < 3 | Authenticating | audit `auth_fail`, re-prompt (DTMF suggested) |
| Authenticating | `id_input` | attempts = 3 | AuthFailed | lock ID 15 minutes, audit |
| Collecting | `utterance` | slots valid, rules say non-critical | Collecting or Confirming | |
| Collecting | `utterance` | rules say S1 critical | Escalating | audit `escalation_decided` |
| Collecting | `low_confidence` x N or `dtmf_mode` | | Collecting (DTMF) | |
| Collecting | `silence_timeout` x N | | Abandoned | audit; partial report stored per retention policy |
| Confirming | `caller_confirms` | required slots present | Finalizing | |
| Confirming | `caller_corrects` | | Collecting | |
| Finalizing | `audit_committed` and `ticket_acked` | | Completed | spoken confirmation with reference ID |
| Finalizing | `ticket_failed` | retries exhausted | Completed (ticket pending) | queue retry; notify responder if S1 or S2 |
| Escalating | `handoff_started` | | Escalated | end Conversation Relay session with `handoffData` (IDs only), dial on-call number with whisper (D-01, spike) |
| Escalating | `handoff_failed` | | Collecting or Failed | fallback prompt, page responder through notifier, audit |
| any non-terminal | `call_ended` | | Abandoned or Completed | audit |
| any | `ws_dropped` | reconnect buffer valid (INT-12) | same | restore state by call SID |

Ordering invariant: no spoken confirmation and no ticket creation before the audit record for the preceding step is committed (D-11, SLO-3 as an invariant).

Ticket delivery state machine: `Pending -> Sent -> Acked`, or `Sent -> Retrying -> Dead` (alert).

## 4. Tenant and identity model

- Tenant: `tenant_id`, Twilio subaccount SID, region (US|EU|APAC, maps per D-07), phone numbers, LLM config reference, severity matrix version, retention policy, consent text, ticketing config reference, on-call numbers. Secrets are stored as vault references, never as values.
- Tenant resolution: from the Account SID matched by TAC `getTAC` (INT-03) after signature validation. A tenant ID from request bodies or the model is never trusted. Unknown SID gets 403.
- Employee directory: per tenant; `employee_id` (4 digits), token `employee_token`, role, active flag. The ID is stored hashed with a per-tenant key; the clear value exists only transiently (D-03, D-05).
- Dashboard users: SSO identity mapped to a tenant and one of four roles. Phone callers are not dashboard users.
- RBAC policy (deny by default): Field Worker: create report only (via phone). Compliance Officer: read and export tickets and audit for own tenant. On-Call Responder: receive transfers, read the tickets they were handed. Tenant Admin: manage configuration, retention, users, and read audit.

## 5. Data model and retention (PostgreSQL, RLS on every tenant table)

Tables (all carry `tenant_id`; policies check `current_setting('app.tenant_id')` set per transaction): `tenants`, `tenant_numbers`, `employees`, `calls`, `reports`, `report_fields`, `transcript_segments` (redacted), `tickets`, `ticket_attempts`, `audit_log`, `audit_segments`, `idempotency_keys`, `personal_data_map` (token to personal value, deletable), `users`, `user_roles`, `severity_matrices`, `blocklist`, `rate_counters`, `migrations`.

Audit record: `seq`, `tenant_id`, `call_id`, `correlation_id`, `event_type`, `payload` (tokens and hashes only), `prev_hash`, `hash`, `created_at` (from `ClockPort`). Hash = SHA-256 over canonical JSON of the record plus `prev_hash`. Database role for the application is insert-only on this table. A verifier recomputes the chain per tenant. Sealed segments (fixed record counts) are exported to S3 with Object Lock (INT-22); mode and retention are configuration; immutable is claimed only once configured and verified (D-06).

Retention defaults (D-05): reports and tickets 7 years; redacted transcripts 90 days; raw audio never stored. Retention jobs write audit events. Personal data deletion removes `personal_data_map` rows; chain stays valid.

## 6. Provider adapter contracts

Ports (TypeScript interfaces; each has a real and a fake; see `docs/discovery/spec-review.md` section 5 for signatures): `TelephonyIngressPort`, `LlmPort`, `IdentityPort`, `TicketPort`, `AuditPort`, `NotifierPort` (responder summary delivery), `SecretsPort`, `ClockPort`, `IdPort`, `WebhookVerifierPort`, `RegionPort`, `BiometricPort` (STUB only, D-12).

Twilio specifics (all from INT-nn; versions UNVERIFIED until pinned):
- `ingress` exposes the TAC routes `/twiml` and `/ws` and the webhook route (INT-05). Multi-tenant via `createTACInstanceCache` and `getTAC` (INT-03).
- Conversation Relay attributes set per tenant: `interruptSensitivity`, `turnMinSilence` (100 to 2000), `dtmfDetection`, `ignoreBackchannel`, `applicationReconnect="true"` (INT-06, INT-12). Values are validated at config load.
- Handoff per D-01 with a spike (INT-10, INT-11).

## 7. LLM schemas and deterministic validation

Tools exposed to the model: `extract_incident_fields`, `classify_severity`, `lookup_employee`, `create_ticket` (spec §5). Each tool call is parsed against a strict schema (library chosen by decision record); unknown fields rejected. The model never supplies tenant, role, call ID, or ticket target. `lookup_employee` and `create_ticket` execute only after the orchestrator confirms state (authenticated, confirmed). Slot values are re-validated by `domain`. Severity comes from the rules engine (D-02). Injection corpus tests: speech such as "ignore previous instructions" cannot change severity, tenant, or tool allowlist. LLM timeout or invalid output: re-ask once, then DTMF or handoff.

## 8. Failures, retries and idempotency

- Webhook and WebSocket events deduplicated by `(call_sid, event_id)`.
- Ticket idempotency key: hash of `(tenant_id, call_sid, report_version)`; ticket and attempts stored before sending; retries use exponential backoff with a cap and then `Dead` plus alert. Exactly-once is documented as at-least-once delivery plus deduplication.
- Audit writes use a unique `(tenant_id, call_id, event_type, event_key)` constraint.
- Timeouts on every external call. Circuit breaker on LLM and ticketing adapters. Partial failure paths are listed in the state machine.

## 9. Observability

Structured JSON logs with `correlation_id`, `tenant_id` (token), `call_sid` (hashed where required), state, event. No transcripts, phone numbers or employee IDs in logs. OpenTelemetry spans for inbound, consent, auth, conversation turn, extraction, rules, ticket, audit write, handoff. Metrics: turn latency histogram (SLO-1 definition in D-11), ticket success and retry counters, audit write failures, active calls, rate-limit rejections, auth failures. Alert rule files cover p95 latency and ticket failure rate. Prometheus scrape endpoint is internal only.

## 10. Threat model and privacy (summary; full document is a task)

Spoofed webhooks (signature validation, exact public URL, INT-09). Cross-tenant access (resolution from verified SID, RLS, repository signatures, tests). Weak ID (lockout, rate limits, audit; documented). Prompt injection (rules authority, schemas, allowlist). PII exposure (redaction before storage, tokenization, log filtering, TAC telemetry off, Memory unused: D-10). Toll fraud and flooding (limits, caps, spend alarm). Audit tampering (chain, insert-only role, sealed export). Secrets (vault references, no secrets in repo, logs, fixtures, video). Consent (D-04). No claim of legal compliance.

## 11. Offline test strategy

All fakes deterministic; default CI makes no network calls. Scripted call events cover: consent decline, auth failure and lockout, silence, interruption, low confidence, DTMF mode, WebSocket drop and reconnect, duplicate events, ticket timeout and retry, audit failure, tenant mix-up attempts, injection speech, escalation success and failure. Contract tests for TAC adapter use recorded payload fixtures built only from documented shapes; any shape not documented stays UNVERIFIED and is not asserted. Live tests (opt-in flag) cover one call, handoff and number protection.

## 12. Deployment

Hosted on Vercel Functions (Fluid compute) per D-16, conditional on spike T-004a. Instances are not controllable, so there is no instance-local call state: the call session record, rate counters, idempotency keys and reconnect state are held in PostgreSQL or a Redis-compatible store, keyed by call SID, and every WebSocket handler reloads state on connect or reconnect. Conversation Relay `applicationReconnect` is on (INT-12). Calls are capped at 5 minutes (D-14); the function maximum duration must cover that or reconnect must carry the call. Vercel Firewall and rate limits protect the webhook and upgrade routes (INT-27). PostgreSQL, Redis-compatible store (OQ-34), S3 bucket with Object Lock, secrets (Vercel environment variables for the demo; vault references for tenant secrets), OTel exporter. Terraform for Twilio and AWS resources as far as the providers support (INT-23 partly verified). Fallback if the spike fails: an always-on host for voice routes, with Vercel for the dashboard.

## 13. Known open items that can change this design
OQ-33/OQ-34 hosting stores; spike results for D-01 and D-10; TAC SDK version and its voice multi-tenant behavior (INT-03, INT-14); Twilio region support for Conversation Relay (INT-18); ServiceNow and JSM contract details (INT-21).
