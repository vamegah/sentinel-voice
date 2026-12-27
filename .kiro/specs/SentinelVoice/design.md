# Design Document

## Overview

SentinelVoice is a multi-tenant, voice-first incident reporting hotline (see `requirements.md`). A field worker calls a tenant phone number, gives consent, authenticates with a 4-digit employee ID, and reports an incident in conversation. The service extracts structured fields with an LLM, sets severity with a deterministic rules engine, creates a ticket, writes a tamper-evident audit trail, and escalates critical incidents to an on-call human.

Approved by the owner on 2026-12-23. Open items are listed at the end. This design is derived from `requirements.md`, `docs/decisions/0001-product-decisions.md` (D-nn), `docs/contest-requirements.md`, `docs/integration-evidence.md` (INT-nn) and `docs/discovery/spec-review.md`. Anything not backed by evidence is marked UNVERIFIED and sits behind an interface with a labeled stub or fake. Unknowns are tracked in `docs/open-questions.md`.

Status vocabulary: PLANNED (not started), and later IMPLEMENTED, TESTED, MOCKED, SIMULATED as work lands. Everything in this document is currently PLANNED.

Design principles:
- The LLM proposes; the deterministic rules engine decides severity and escalation (REQ §4.3, D-02).
- LLM output is untrusted and is schema-validated before any side effect.
- Tenant context comes only from a verified Twilio request, never from request bodies or the model.
- One deployable (modular monolith); module boundaries are enforced by interfaces.
- Contracts are written before the code that implements them.

## Architecture

### System context

Actors: Field Worker (phone), Compliance Officer (dashboard), On-Call Responder (phone and dashboard), Tenant Admin (dashboard), Judges (phone). External systems: Twilio (Voice, Conversation Relay, Agent Connect SDK), one LLM provider (OpenAI first, D-08), ticketing systems (webhook live; ServiceNow and JSM mock-tested, D-09), PostgreSQL, a Redis-compatible store, S3, a secrets vault, an OIDC/SAML identity provider for the dashboard, an OpenTelemetry collector and Prometheus.

Trust boundaries: public internet to the Twilio webhooks and WebSocket (untrusted until the signature is verified and the tenant resolved); service to LLM (output untrusted); service to ticketing (per-tenant credentials); dashboard users (authenticated, RBAC).

```mermaid
graph LR
  Caller[PSTN caller] --> Twilio[Twilio number and Conversation Relay]
  Twilio -->|webhook and WebSocket| Ingress[ingress: TAC server]
  Ingress --> Orchestrator[orchestrator: call state machine]
  Orchestrator --> Domain[domain: rules, slots, RBAC]
  Orchestrator --> LLM[LLM adapter]
  Orchestrator --> Ticketing[ticketing adapter]
  Orchestrator --> Audit[audit store]
  Orchestrator --> Handoff[handoff: dial on-call responder]
  Admin[admin API and dashboard] --> Persistence[(PostgreSQL with RLS)]
  Audit --> Persistence
  Audit -->|sealed segments| S3[(S3 Object Lock)]
  Orchestrator --> Session[(Redis-compatible session store)]
```

### Call and session state machine

States: `Ringing`, `ConsentPending`, `Authenticating`, `Collecting`, `Confirming`, `Finalizing`, `Escalating`, and terminals `Completed`, `Escalated`, `AuthFailed`, `Declined`, `Abandoned`, `Failed`. The machine is a table of `(state, event, guard) -> (state, effects)`. Unlisted combinations throw `InvalidTransition`, which is logged with the correlation ID and moves a live call to `Failed` with a safe spoken message. A call already in a terminal state stays there, so a late event cannot reopen or overwrite a finished call (implemented in T-018, `src/orchestrator/fsm.ts`). Thresholds for consent timeouts, silence and low-confidence turns are configuration; the first silence or low-confidence turn re-prompts before the limit is reached.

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

Ordering invariant: no spoken confirmation and no ticket creation happen before the audit record for the preceding step is committed (D-11, SLO-3 stated as an invariant).

Ticket delivery state machine: `Pending -> Sent -> Acked`, or `Sent -> Retrying -> Dead` (alert).

### Deployment

Hosted on Vercel Functions (Fluid compute) per D-16, conditional on spike T-004a. Instances are not controllable, so there is no instance-local call state. The call session record, rate counters, idempotency keys and reconnect state live in PostgreSQL or a Redis-compatible store, keyed by call SID, and every WebSocket handler reloads state on connect or reconnect. Conversation Relay `applicationReconnect` is on (INT-12). Calls are capped at 5 minutes (D-14); the function maximum duration must cover that or reconnect must carry the call. Vercel Firewall and rate limits protect the webhook and upgrade routes (INT-27).

Other runtime pieces: PostgreSQL, a Redis-compatible store (OQ-34), an S3 bucket with Object Lock, secrets (Vercel environment variables for the demo; vault references for tenant secrets), and an OTel exporter. Terraform covers Twilio and AWS resources as far as the providers support (INT-23 partly verified). Fallback if the spike fails: an always-on host for the voice routes, with Vercel for the dashboard.

## Components and Interfaces

### Modules (single deployable, modular monolith)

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

### Ports

TypeScript interfaces. Each has a real implementation and a deterministic fake. Proposed signatures are in `docs/discovery/spec-review.md` section 5.

| Port | Purpose |
|---|---|
| `TelephonyIngressPort` | Normalized call events in; speak, configure and end-with-handoff out |
| `LlmPort` | Propose turns and tool calls; output is untrusted |
| `IdentityPort` | Verify an employee ID against the tenant directory |
| `TicketPort` | Create a ticket with an idempotency key |
| `AuditPort` | Append audit events; verify the chain |
| `NotifierPort` | Deliver the responder summary |
| `SessionStorePort` | Shared call state, rate counters and reconnect state (D-16) |
| `SecretsPort` | Resolve vault references |
| `ClockPort`, `IdPort` | Injected time and IDs for deterministic tests |
| `WebhookVerifierPort` | Twilio signature validation |
| `RegionPort` | Tenant region to provider endpoint mapping (D-07) |
| `BiometricPort` | STUB only (D-12) |

### Twilio integration

All from INT-nn; SDK versions are UNVERIFIED until pinned.
- `ingress` exposes the TAC routes `/twiml` and `/ws` and the webhook route (INT-05). Multi-tenant through `createTACInstanceCache` and `getTAC` (INT-03).
- Conversation Relay attributes are set per tenant: `interruptSensitivity`, `turnMinSilence` (100 to 2000), `dtmfDetection`, `ignoreBackchannel`, `applicationReconnect="true"` (INT-06, INT-12). Values are validated at config load.
- Handoff follows D-01, with a spike (INT-10, INT-11).

### LLM tools

Tools exposed to the model: `extract_incident_fields` and `classify_severity` (`src/orchestrator/tools.ts`). Each tool call is parsed against a strict schema (library chosen by decision record), and unknown fields are rejected. The model never supplies the tenant, role, call ID or ticket target. The other two REQ §5 operations, employee lookup and ticket creation, are not model tools: the orchestrator runs them itself, only after it confirms state (authenticated, confirmed). Corrected 2026-12-27 by the implementation audit (A-D2); the earlier text listed all four as model tools. Slot values are re-validated by `domain`. Severity comes from the rules engine (D-02).

### Contracts

Contracts are written before the code that implements them and live in `contracts/`: OpenAPI for HTTP, AsyncAPI for the Conversation Relay WebSocket subset, JSON Schema for the LLM tool, ticket webhook, handoff and audit payloads. The contract-first hook (`.kiro/policies/contracts.json`) enforces this for `src/ingress/`, `src/admin/`, `src/adapters/ticketing/`, `src/orchestrator/tools`, `src/orchestrator/handoff` and `src/persistence/audit`.

## Data Models

### Tenant and identity

- **Tenant:** `tenant_id`, Twilio subaccount SID, region (US, EU or APAC; mapping per D-07), phone numbers, LLM config reference, severity matrix version, retention policy, consent text, ticketing config reference, on-call numbers. Secrets are stored as vault references, never as values.
- **Tenant resolution:** from the Account SID matched by TAC `getTAC` (INT-03) after signature validation. A tenant ID from request bodies or the model is never trusted. An unknown SID gets 403.
- **Employee directory:** per tenant: `employee_id` (4 digits), `employee_token`, role, active flag. The ID is stored hashed with a per-tenant key; the clear value exists only transiently (D-03, D-05).
- **Dashboard users:** SSO identity mapped to a tenant and one of four roles. Phone callers are not dashboard users.
- **RBAC policy (deny by default):** Field Worker creates reports only (by phone). Compliance Officer reads and exports tickets and audit for their own tenant. On-Call Responder receives transfers and reads the tickets handed to them. Tenant Admin manages configuration, retention and users, and reads audit.

### Tables (PostgreSQL, RLS on every tenant table)

All tables carry `tenant_id`. Policies check `current_setting('app.tenant_id')`, which is set per transaction: `tenants`, `tenant_numbers`, `employees`, `calls`, `reports`, `report_fields`, `transcript_segments` (redacted), `tickets`, `ticket_attempts`, `audit_log`, `audit_segments`, `idempotency_keys`, `personal_data_map` (token to personal value, deletable), `users`, `user_roles`, `severity_matrices`, `blocklist`, `rate_counters`, `migrations`.

### Audit record

Fields: `seq`, `tenant_id`, `call_id`, `correlation_id`, `event_type`, `payload` (tokens and hashes only), `prev_hash`, `hash`, `created_at` (from `ClockPort`). `hash` is SHA-256 over the canonical JSON of the record plus `prev_hash`. The application database role is insert-only on this table. A verifier recomputes the chain per tenant. Sealed segments (fixed record counts) are exported to S3 with Object Lock (INT-22); mode and retention are configuration. The store is called immutable only once the bucket is configured and verified (D-06).

### Retention

Defaults (D-05): reports and tickets 7 years; redacted transcripts 90 days; raw audio never stored. Retention jobs write audit events. A personal-data deletion removes `personal_data_map` rows and leaves the chain valid.

### Severity matrix

Per-tenant versioned JSON with levels S1 (critical) to S4 (low or near-miss), keyed on structured fields (injury type, lost time, hazard type, immediate risk, regulatory category) (D-02). Every ticket and audit record references the matrix version used.

## Correctness Properties

Each property is stated so it can be checked by a test, property-based where marked. They restate rules already in the requirements and decisions; they add no new behavior.

1. **Rules authority.** For any LLM proposal and any slot set, the stored severity equals the rules-engine result for that slot set and matrix version. An LLM proposal can never lower it. *Property test.* Validates REQ §4.3, D-02.
2. **Escalation determinism.** For the same slot set and matrix version, the escalation decision is always the same, and every S1 result escalates. *Property test.* Validates REQ §4.3, REQ §6 Human Handoff.
3. **State machine closure.** For any state and event pair not in the transition table, the machine raises `InvalidTransition` and ends in `Failed`; it never reaches an unlisted state. *Property test over all pairs.* Validates steering rule 30.
4. **Tenant isolation.** For any two tenants A and B and any repository call made with A's context, no row of B is read or written. *Property test plus RLS integration test.* Validates REQ §6 Multi-tenancy.
5. **Idempotent tickets.** For any number of repeated deliveries of the same call event or ticket request, exactly one ticket exists for that idempotency key. *Property test.* Validates REQ §6 Idempotency, FR-20.
6. **Audit chain integrity.** For any sequence of appended events, the verifier passes; for any single modification, deletion or reordering, it fails. *Property test.* Validates REQ §4.4, D-06.
7. **Audit before confirmation.** In every scripted call trace, no spoken confirmation and no ticket creation occur before the audit record of the preceding step is committed. Validates D-11.
8. **No personal data in audit or handoff.** For any generated report, audit payloads and `handoffData` contain only tokens, IDs and hashes. Validates D-01, D-05, INT-11.
9. **Redaction before persistence.** For any transcript text containing phone numbers, emails or directory names, the stored segment contains none of them. *Property test.* Validates D-04.
10. **Model cannot set trusted fields.** For any tool-call payload, fields for tenant, role, call ID or ticket target are rejected. *Property test with an injection corpus.* Validates REQ §5, steering rule 30.
11. **Lockout.** For any employee ID, the third failed attempt within the window ends in `AuthFailed` and later attempts are refused for 15 minutes. Validates D-03.
12. **Signature enforcement.** For any request with a missing or wrong Twilio signature, the request is rejected before any state change. Validates REQ §6 Security, INT-09.

## Error Handling

- **Duplicate events:** webhook and WebSocket events are deduplicated by `(call_sid, event_id)`.
- **Ticket delivery:** the idempotency key is a hash of `(tenant_id, call_sid, report_version)`. The ticket and attempts are stored before sending. Retries use exponential backoff with a cap, then `Dead` plus an alert. Exactly-once is documented as at-least-once delivery plus deduplication.
- **Audit writes:** a unique `(tenant_id, call_id, event_type, event_key)` constraint prevents duplicates. An audit write failure stops the step it belongs to.
- **External calls:** every external call has a timeout. LLM and ticketing adapters have a circuit breaker.
- **LLM failure:** on a timeout or invalid output, re-ask once, then switch to DTMF or hand off.
- **Call path failures:** consent timeout, authentication lockout, silence, handoff failure and WebSocket drop each have an explicit transition in the state machine above.
- **Invalid transitions:** raise `InvalidTransition`, log with the correlation ID, play a safe message, end in `Failed`.
- **Caller-facing messages:** never expose internal errors; use plain-language prompts.

## Testing Strategy

- **Default tests are offline:** all fakes are deterministic and default CI makes no network calls, paid calls or live calls.
- **Unit and property tests:** domain logic (slots, severity, escalation, RBAC, redaction), the state machine, and each correctness property above. Property tests use a TypeScript property-testing library chosen in T-001.
- **Scripted call tests:** replayed call events cover consent decline, authentication failure and lockout, silence, interruption, low confidence, DTMF mode, WebSocket drop and reconnect, duplicate events, ticket timeout and retry, audit failure, tenant mix-up attempts, injection speech, and escalation success and failure.
- **Integration tests:** against a local PostgreSQL for RLS, idempotency and the audit chain.
- **Contract tests:** the TAC adapter uses payload fixtures built only from documented shapes. Undocumented shapes stay UNVERIFIED and are not asserted. ServiceNow and JSM adapters run against mock servers.
- **Live tests:** opt-in only, behind an explicit flag, never in default CI. They cover one call, the handoff and number protection.
- **Hooks:** tests run on save (`.kiro/hooks/run-tests-on-save.json`), and the release check runs typecheck, lint and tests.

## Observability

Structured JSON logs with `correlation_id`, `tenant_id` (token), `call_sid` (hashed where required), state and event. No transcripts, phone numbers or employee IDs in logs. OpenTelemetry spans cover inbound, consent, auth, conversation turn, extraction, rules, ticket, audit write and handoff. Metrics: a turn latency histogram (SLO-1 definition in D-11), ticket success and retry counters, audit write failures, active calls, rate-limit rejections and auth failures. Alert rule files cover p95 latency and ticket failure rate. The Prometheus scrape endpoint is internal only.

## Security and Privacy

A summary; the full threat model is task T-006 (`docs/threat-model.md`).
- **Spoofed webhooks:** signature validation against the exact public URL (INT-09).
- **Cross-tenant access:** tenant resolved from the verified SID, RLS, repository signatures, tests.
- **Weak employee ID:** lockout, rate limits, audit; the weakness is documented.
- **Prompt injection:** rules authority, schemas, tool allowlist.
- **Personal data:** redaction before storage, tokenization, log filtering, TAC telemetry off, Conversation Memory unused (D-10).
- **Toll fraud and flooding:** limits, caps, spend alarm.
- **Audit tampering:** hash chain, insert-only role, sealed export.
- **Secrets:** vault references; no secrets in the repo, logs, fixtures or video.
- **Consent:** per D-04. No claim of legal compliance.

## Open Items

Hosting stores (OQ-33, OQ-34); spike results for D-01 and D-10; TAC SDK version and its voice multi-tenant behavior (INT-03, INT-14); Twilio region support for Conversation Relay (INT-18); ServiceNow and JSM contract details (INT-21).
