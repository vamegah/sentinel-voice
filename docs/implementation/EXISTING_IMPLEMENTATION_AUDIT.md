# Existing implementation audit

Date: 2026-12-27. Branch `task/audit-existing-implementation`, based on main `06b50fe`.
Scope: read-only audit of the code, tests and documents in this repository against `.kiro/specs/SentinelVoice/requirements.md` and the contest rules in `docs/contest-requirements.md`. No application code was changed.

Status labels:

- **COMPLETE**: built, and tested offline with deterministic fakes or local PostgreSQL. COMPLETE does not mean tried on a real call or against a real vendor; that is stated per row.
- **PARTIAL**: some of the requirement is built and tested; a named part is not.
- **MISSING**: not built.
- **DEFECTIVE**: built, but wrong or inconsistent with its own documents.
- **BLOCKED**: cannot proceed without an owner action (account upgrade, spend, hosting choice).

## Evidence collected in this audit

| Check | Command | Result |
|---|---|---|
| Type check (server and browser) | `npm run typecheck` | exit 0 |
| Lint | `npm run lint` | exit 0 |
| Unit and contract tests | `npm test` | 44 files passed, 11 skipped; 915 tests passed, 91 skipped |
| PostgreSQL integration tests | `npm run test:db` with `SENTINEL_TEST_DATABASE_URL` set to the local container | 11 files passed; 91 tests passed |
| Secret scan of tracked files | `git grep` for Account SIDs, API key SIDs, `sk-` keys and +1 numbers | no SIDs or keys; only the fictional 555-01xx numbers in fixtures and the AsyncAPI example |

The 91 skipped tests in `npm test` are the PostgreSQL tests, which run under `test:db`, and the opt-in live test `tests/live/openai.live.test.ts`.

## 1. Existing architecture

One Node.js 24 / TypeScript process (`src/server/main.ts`, composed in `src/server/service.ts`) with these layers:

| Layer | Files | Notes |
|---|---|---|
| Telephony ingress | `src/ingress/tac-ingress.ts`, `relay-callback.ts`, `handoff-routes.ts`, `verify.ts`, `relay-config.ts`, `relay-events.ts`, `relay-output.ts`, `call-timer.ts`, `input.ts`, `dispatch.ts` | TAC TypeScript SDK 2.8.0 `TACServer` with `createTACInstanceCache` (multi-tenant `getTAC` by Account SID), `VoiceChannel` in Conversation Relay-only mode (no Conversation Memory, no Conversation Orchestrator, telemetry off, D-10). Our own signed routes for the `<Connect action>` callback and the `<Dial>` whisper and result. |
| Admission | `src/abuse/admission.ts` | Residency check, blocklist, per-caller and per-tenant limits, concurrent-call cap, before any TwiML. |
| Orchestration | `src/orchestrator/call-orchestrator.ts`, `fsm.ts`, `interpret.ts`, `keypad.ts`, `tools.ts`, `prompts.ts`, `handoff.ts`, `ticket-retry.ts` | Explicit call state machine; LLM output parsed against strict tool schemas before use. |
| Domain | `src/domain/severity.ts`, `escalation.ts`, `slots.ts`, `rbac.ts`, `redact.ts`, `audit-chain.ts`, `idempotency-keys.ts` | Deterministic severity rules and escalation; no LLM input decides severity. |
| Provider adapters | `src/adapters/llm/*` (OpenAI-compatible incl. OpenRouter, Anthropic, Gemini, router), `ticketing/*` (webhook, ServiceNow, JSM, router), `notifier/responder.ts`, `secrets/{env,vault}.ts`, `biometric/stub.ts`, `identity/postgres.ts`, `session/in-memory.ts` | Ports in `src/ports/`. |
| Persistence | `src/persistence/*`, migrations 0001 to 0008 | PostgreSQL 17 with row-level security per tenant; 7 SECURITY DEFINER functions, all listed in `tests/integration/definer-functions.test.ts`. |
| Tenancy | `src/tenancy/{config,region,context}.ts` | Tenant context comes from the verified Account SID (voice) or the admin session (dashboard), never from the client. |
| Admin and dashboard | `src/admin/server.ts`, `session.ts`, `sso.ts`, `views.ts`, `problem.ts`, `src/admin/web/*` | Fastify admin API (cookie session plus CSRF header, role check on every route), OIDC and SAML sign-in, plain-TypeScript dashboard with 5-second polling. |
| Observability | `src/observability/log.ts` | Structured JSON logs with correlation IDs and redaction. No tracing or metrics. |
| Contracts | `contracts/openapi/{ingress,admin}.json`, `contracts/asyncapi/conversation-relay.json`, `contracts/schemas/*` | Contract tests in `tests/contracts/`. |

Runtime state: call sessions live in an in-memory store (`InMemorySessionStore`), so the service runs as one instance. The only tested deployment is the owner's machine behind a Cloudflare Quick Tunnel (decision 0005). The hosting decision D-16 (Vercel) is not implemented; OQ-33 and OQ-34 are open.

## 2. Requirement areas

### 2.1 Inbound voice — PARTIAL (live path BLOCKED)

- COMPLETE offline: `POST /twiml` returns `<Connect><ConversationRelay>` TwiML with the tenant's consent greeting; unknown Account SID and bad signatures get 403; a number the tenant does not own gets `<Reject/>` (`tests/ingress/tac-ingress.test.ts`, `tests/integration/service.test.ts`).
- BLOCKED: no real call has reached the service. Conversation Relay is not available on the trial account (`docs/operations.md`), the Predictive and Generative AI/ML Features Addendum must be accepted in the Console, and no number is purchased (T-030, OQ-21, OQ-28).
- MISSING: hosting that stays up until 2027-02-16 (OQ-33, OQ-34).

### 2.2 Agent Connect and Conversation Relay — PARTIAL

- COMPLETE offline: TAC SDK 2.8.0 `TACServer` and `createTACInstanceCache` with per-tenant auth-token signature checks on `/twiml`, the `/ws` upgrade and our callback routes; Conversation Relay settings `interruptible="any"`, `interruptSensitivity`, `turnMinSilence`, `dtmfDetection`, `ignoreBackchannel`, reconnect, validated per tenant (T-031, T-032).
- Conversation Relay-only mode is a documented TAC mode ("ConversationRelay-Only Mode: Get started quickly with TAC's voice plumbing (TwiML, WebSocket, callbacks) before adding Conversation Orchestrator or Conversation Memory", twilio-agent-connect-python README, read 2026-12-27). The TypeScript server starts and serves TwiML without a conversation configuration ID in our tests. Whether a real call works the same way is UNVERIFIED until T-033 and T-036.
- PARTIAL: the spike T-033 (TAC without Memory, whether app code can send `end`) has only offline evidence.

### 2.3 Caller identity and tenant verification — COMPLETE (offline)

- Tenant from the verified Account SID, then the dialed number must belong to that tenant.
- 4-digit employee ID by speech or keypad, checked against the tenant's `employees` table through `PostgresIdentity`. The table stores only an HMAC-SHA256 of the ID under a per-tenant key; lockout after failed attempts (`tests/orchestrator/keypad.test.ts`, `tests/integration/service.test.ts`).
- The 4-digit ID is the whole caller credential (OQ-05, decision D-03); there is no separate PIN.
- Voice biometrics: STUB that always answers "unavailable" (`src/adapters/biometric/stub.ts`), as decided (OQ-16). Not used by the call flow.

### 2.4 Conversational intake — PARTIAL

- COMPLETE offline: consent, slot filling for the six slots, read-back and confirmation, barge-in events, keypad fallback after repeated unclear speech (`tests/orchestrator/call-flow.test.ts`, `fsm.test.ts`, `interpret.test.ts`).
- PARTIAL: the orchestrator handles a `silence` event (consent timeout, "are you still there?"), but no ingress code produces one. Conversation Relay sends no silence message, and the planned no-input timer was never built (header of `src/ingress/tac-ingress.ts`). On a live call a silent caller is only ended by the 300-second call cap.
- PARTIAL: Conversation Relay prompt messages carry no confidence value (INT-29), so `relay-events.ts` passes every live turn as fully confident. The low-confidence switch to keypad can only be triggered by the "unclear speech" text heuristic, not by recognizer confidence.

### 2.5 Structured extraction — COMPLETE (offline), with a spec drift

- COMPLETE: the model gets the tools `extract_incident_fields` and `classify_severity` (`src/orchestrator/tools.ts`); arguments are parsed against strict schemas and unknown keys rejected; slot values re-validated in `src/domain/slots.ts`; prompt-injection corpus test (`tests/injection/`).
- Tested only against a local fake OpenAI-compatible API. The opt-in live test exists but no recorded live run against OpenRouter `openai/gpt-4o-mini`.
- DEFECTIVE (document): `design.md` "LLM tools" says the model is also given `lookup_employee` and `create_ticket`. The code runs employee lookup and ticket creation in the orchestrator, outside the model, which is the stricter option. The design text was wrong, not the code; it was corrected during this audit.

### 2.6 Deterministic severity — COMPLETE (offline)

- `src/domain/severity.ts` and `escalation.ts` apply the tenant's versioned matrix; the model's proposal is recorded but the rules decide (`tests/domain/severity.test.ts`, `escalation.test.ts`, including property tests).

### 2.7 Incident persistence and lifecycle — COMPLETE (offline)

- Calls, reports, redacted transcripts, audit chain and ticket idempotency keys stored in PostgreSQL under RLS (`tests/integration/orchestrator-postgres.test.ts`).
- Webhook ticketing with durable retry and dead letter, one ticket per report (T-042). ServiceNow and JSM: MOCKED.
- Retention purge and personal-data deletion (T-044). OQ-37 (idempotency key retention) open.

### 2.8 Escalation and notifications — PARTIAL

- COMPLETE offline: rules decide escalation; the call ends the relay session with IDs-only handoff data; the `<Connect action>` callback answers `<Dial answerOnBridge>` with a whisper; failure fallback; responder notice stored and shown on the dashboard; optional notice webhook (T-040, T-041).
- PARTIAL: the handoff has never run on a real call (G-2), so "warm transfer" is not claimed. The responder hears a whisper built from the stored report; the requirement's "partial transcript" is not passed (only extracted fields and severity), by design D-01.

### 2.9 Audit and compliance — PARTIAL

- COMPLETE offline: hash-chained audit log with verifier (`npm run audit:verify`), tamper tests, audit of rejections, config and role changes.
- MOCKED: sealed segments to S3 with Object Lock (no bucket exists). The audit store is called tamper-evident, never immutable.
- MISSING: audited CSV and JSON export (the admin API answers 501; T-056).
- No legal or regulatory compliance is claimed anywhere; confirmed in README.

### 2.10 Enterprise dashboard — PARTIAL

- COMPLETE offline: tickets, audit trail with verification, settings with ETag and CSRF, users and roles, responder notices; tested through the admin server with a SIMULATED local OIDC provider (`tests/integration/dashboard.test.ts`, `tests/admin/web-render.test.ts`).
- PARTIAL: never opened in a real browser; no screenshot or manual check recorded. Exports missing (see 2.9).

### 2.11 Security, authorization and tenant isolation — COMPLETE (offline), with open items

- COMPLETE: Twilio signature checks on every voice route and the WebSocket upgrade; RLS with cross-tenant denial tests; SECURITY DEFINER functions with a pinned `search_path` (G-11); RBAC on every admin route; session-only tenant; CSRF; no secrets in source; log redaction tests.
- MOCKED: AWS Secrets Manager. Environment variables are the tested secret source.
- MISSING: mTLS to downstream ticketing (INT-21 UNVERIFIED); encryption at rest is a property of the hosting, which is not chosen.
- Not done: the M5 security review against `docs/threat-model.md` (T-061) and the failure-injection pass (T-062).

### 2.12 End-to-end voice testing — PARTIAL (live BLOCKED)

- Offline: the TAC ingress test runs consent, keypad and spoken ID turns over a signed WebSocket and ends the call through the signed callback; the PostgreSQL orchestrator test runs a full report to ticket. These are separate harnesses.
- MISSING: one offline test that drives the composed service (`src/server/service.ts`) over the WebSocket from `/twiml` through report, rules, ticket and dashboard.
- BLOCKED: no live call (T-036), no latency measurement (T-060).

## 3. Defects

| ID | Defect | Evidence | Severity for the demo |
|---|---|---|---|
| A-D1 | Silence on a live call is never detected; the orchestrator's silence path is unreachable. | `src/orchestrator/call-orchestrator.ts` handles `kind: "silence"`; no producer in `src/ingress/`. | Medium: a silent caller waits up to 300 s. |
| A-D2 | `design.md` lists `lookup_employee` and `create_ticket` as model tools; the code does not expose them. | `design.md` "LLM tools"; `src/orchestrator/tools.ts` line 16. | Low: `design.md` corrected during this audit. |
| A-D3 | Stale header comment in `src/ingress/tac-ingress.ts` says admission and the responder `<Dial>` are "not here yet"; both are built. | File header, lines 14 to 16. | Low. |
| A-D4 | Decision D-16 requires call state in a shared store for Vercel, but the service uses the in-memory store. Consistent with decision 0005 (local single instance), inconsistent with D-16 if Vercel is used. | `docs/decisions/0001-product-decisions.md` D-13 amendment; `src/server/service.ts` line 96. | High if hosted on Vercel; none on a single long-running host. |

## 4. Twilio integration findings

Sources read 2026-12-27: TAC overview (https://www.twilio.com/docs/conversations/agent-connect/overview, page modified 2026-11-13), TAC quickstart, twilio-agent-connect-python README (https://github.com/twilio/twilio-agent-connect-python), pat-and-hueys-coffee (https://github.com/zeu-twilio/pat-and-hueys-coffee), Conversation Relay overview and onboarding (https://www.twilio.com/docs/voice/conversationrelay), npm metadata for `twilio-agent-connect` (2.8.0 is still the latest release). The Python API reference site was not fetched in full.

1. Keep the current integration. TAC with `VoiceChannel` in Conversation Relay-only mode is a documented mode; multi-tenant `getTAC` with `createTACInstanceCache` matches the documented pattern ("Each request is matched to its tenant by Account SID and validated with that tenant's auth token").
2. The quickstart path (Conversation Memory plus Conversation Orchestrator configuration, `TWILIO_CONVERSATION_CONFIGURATION_ID`) is not needed for relay-only mode. Adopting it would store caller profiles in Twilio, which decision D-10 declined.
3. pat-and-hueys-coffee uses TAC with OpenAI GPT-Live speech-to-speech over Media Streams. That replaces Conversation Relay and puts conversation control in the model, which conflicts with the "rules engine disposes" requirement. Not a reason to change.
4. TAC docs say instance-local conversation state needs a shared store or hash routing for more than one instance. This matches A-D4.
5. TAC's documented human handoff goes to a Studio Flow or Flex. We use `<Connect action>` plus `<Dial>`, which the requirement allows ("via Twilio `<Dial>` or Agent Connect handoff").
6. Owner prerequisites before any live call: a paid (upgraded) account, the AI/ML Features Addendum accepted under Console, Voice, Settings, Privacy & Security, a purchased number with its voice URL set to `/twiml`, and a public https host.

## 5. Security findings

- No secrets, Account SIDs or real phone numbers in tracked files (scan above).
- Signature validation is tested for each voice route and for cross-tenant tokens.
- Tenant isolation is enforced by RLS and tested for every repository; admin routes take the tenant from the session only.
- Open: the judge-facing number needs spend protection (T-071, a Twilio usage trigger or spend alarm) before it is published. Admission limits exist in code, but no account-level cap is configured.
- Open: the dashboard demo sign-in uses a SIMULATED local IdP; a public judge-facing dashboard would need a decided access method (OQ-26).
- Open: T-061 security review and T-062 failure-injection pass not started.

## 6. Hackathon judging gaps

| Criterion | Current evidence | Gap |
|---|---|---|
| Technological Implementation | TAC multi-tenant server, tuned Conversation Relay, rules plus LLM hybrid, RLS, signed routes, 1006 tests. | No live call proves it works. No latency number. |
| Design | Consent, barge-in, keypad fallback, read-back, `<Dial>` handoff. | Never heard on a phone; silence handling gap (A-D1); prompts not tuned by ear. |
| Potential Impact | Structured ticket and audit trail per call; dashboard. | Needs the live demo showing a report in about 60 s and the ticket appearing. |
| Innovation | Deterministic triage over LLM proposals, tamper-evident audit, residency guard. | Needs to be shown, not only described. |
| Presentation | Nothing yet. | Video with a live call in the first 10 to 15 s, Devpost text, architecture diagram, judge instructions (T-070 to T-075). |

Submission blockers: live call path, judge number live until 2027-02-16, hosting, video, Devpost text. Everything else is enhancement.
