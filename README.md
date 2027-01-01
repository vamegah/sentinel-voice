# SentinelVoice: Voice-Activated Incident & Compliance Reporting Hotline

A multi-tenant, voice-first hotline where field workers phone in safety incidents. The call is handled by a real-time voice agent built on Twilio Agent Connect and Conversation Relay. It authenticates the caller, collects a structured report, decides severity with deterministic rules, escalates critical incidents to a human responder, creates a ticket and keeps a tamper-evident audit trail. Entered in the Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent).

## Status (2026-12-29)

Work in progress. Milestones M0 to M4 are built and tested offline. **No live phone call has been made yet**: Conversation Relay is not available on Twilio trial accounts, so the live steps wait for an account upgrade. Nothing below has been run against a real Twilio call, a real LLM or a real external system unless it says so.

Labels used here (contest rule: everything shown must be implemented and tested; anything else is labeled):
- **Tested offline**: implemented and tested with fakes, local servers and a local PostgreSQL; not yet run live.
- **MOCKED**: adapter tested only against a mocked provider; never called against the real service.
- **SIMULATED**: a stand-in we run ourselves (scripted calls, the local identity provider, the local ticket receiver).
- **STUB**: placeholder that does nothing real.
- **PLANNED**: not built yet.

| Capability | Status | Notes |
|---|---|---|
| Call intake on Agent Connect and Conversation Relay, Twilio signature checks on every request | Tested offline | Signed loopback tests on the TAC SDK 2.8.0 server; behavior on a real call UNVERIFIED |
| Multi-tenant routing by Account SID, tenant context on every data access, row-level security | Tested offline | Local PostgreSQL |
| Barge-in tuning (`interruptSensitivity`, `turnMinSilence`, `speechTimeout`) per tenant | Tested offline | Values are in the generated TwiML; not tuned by ear on a call yet |
| Consent prompt, employee ID by speech or keypad, lockout | Tested offline | |
| Keypad fallback after unclear speech | Tested offline | Conversation Relay sends no recognizer confidence, so "unclear" is a text rule, not recognizer confidence (R-21) |
| Silence handling: re-prompt, then end an abandoned call | Tested offline | Live timing UNVERIFIED |
| Report collection through LLM tool calls, validated before use | Tested offline | OpenAI-compatible adapter (OpenAI or OpenRouter) against a local fake API; not called live |
| Deterministic severity rules and escalation | Tested offline | The model never decides severity |
| Responder handoff: `<Dial>` with a whisper, failure fallback, responder notice | Tested offline | Not tried on a call, so a "warm transfer" is not claimed |
| Webhook ticketing with durable retry and one ticket per report | Tested offline | SIMULATED local ticket receiver and PostgreSQL; failure-injection pass in `tests/failure/` |
| ServiceNow and Jira Service Management ticketing | MOCKED | Mock servers only |
| Hash-chained audit log and verifier | Tested offline | Tamper-evident, not immutable |
| Sealed audit export to S3 with Object Lock | MOCKED | No bucket exists; no segment is called immutable |
| Retention purge, personal-data deletion, idempotency key expiry | Tested offline | Local PostgreSQL; no legal compliance is claimed |
| Data residency guard (deployment and LLM region, tenant opt-in) | Tested offline | A configuration guard; no end-to-end residency is claimed (see `docs/operations.md`) |
| Abuse controls: blocklist, per-caller and per-tenant limits, call cap, per-address limit on refused Twilio requests | Tested offline | Threat-model F-04, F-05 and F-08 narrowed or fixed; see `docs/threat-model.md` |
| Spend alarm receiver for Twilio usage triggers (alert only, never blocks calls) | Tested offline | The trigger itself is not created yet. Whether Twilio signs the callback is UNVERIFIED, so an unsigned one is confirmed with Twilio's REST API (decision 0025), which has not been called live |
| Secrets from environment variables | Tested offline | Used for local runs |
| Secrets from AWS Secrets Manager | MOCKED | |
| Anthropic and Gemini adapters | MOCKED | |
| Voice biometrics | STUB | Always answers "unavailable"; not used by the call flow |
| Admin API with session, CSRF and role checks on every route | Tested offline | Local PostgreSQL |
| Dashboard sign-in with OIDC and SAML | Tested offline | Fake OIDC issuer and synthetic SAML responses; no real identity provider connected |
| Dashboard UI: tickets, audit trail with verification, settings, users, notices | Tested offline | Checked in Edge with the SIMULATED identity provider; views with ticket data wait for a call |
| Audited CSV and JSON export (Compliance Officer) | Tested offline | Download not yet tried in a browser |
| OpenTelemetry spans per call stage, ticket retry and admin request | Tested offline | In-memory exporter; never sent to a real collector |
| Prometheus metrics and alert rules (SLO-1 latency, SLO-2 ticket acknowledgement, failures, spend) | Tested offline | `promtool` checks the rules; never scraped by a real Prometheus |
| SLO results (p95 latency, ticket success rate) | PLANNED | Need real calls (T-060) |
| Terraform for the audit bucket, secrets and the demo number | Tested offline | `terraform validate` only; never planned or applied |
| Shared call-state store in PostgreSQL | Tested offline | For more than one instance; default is in memory |
| Hosting on AWS EC2 with Caddy (`voice.aerobriefs.com`, `admin.aerobriefs.com`), deployed like CrisisLine | Deployed and destroyed once with synthetic data (2026-12-31) | Decision 0026 (CloudFormation, ECR, SSM, gated GitHub Actions); the containers passed the hosting spike on a developer machine with synthetic data and the server script is tested offline; not yet created in AWS |
## Run it

Needs Node 22.13.0 or later and, for the database tests and the local service, Docker.

```bash
npm ci
npm run typecheck
npm run lint
npm test            # offline tests; no network, no paid services, no credentials
npm run build
```

Database tests against a local PostgreSQL 17 (`docker-compose.yml`):

```bash
npm run db:up
# PowerShell: $env:SENTINEL_TEST_DATABASE_URL='postgresql://sentinel_owner@127.0.0.1:55432/sentinelvoice_dev'
# bash:       export SENTINEL_TEST_DATABASE_URL=postgresql://sentinel_owner@127.0.0.1:55432/sentinelvoice_dev
npm run test:db
```

Running the service locally for a live call (a Twilio account with Conversation Relay, a tunnel and an LLM key are needed) is described step by step in [`docs/operations.md`](docs/operations.md). Settings are listed in [`.env.example`](.env.example); real values go only in an untracked `.env.local`.

## Key documents
- Requirements (authoritative): `.kiro/specs/SentinelVoice/requirements.md`; design and tasks in the same folder
- Implementation status per task, with commands and results: `docs/implementation-status.md`
- External API evidence and what is still UNVERIFIED: `docs/integration-evidence.md`
- Decisions: `docs/decisions/`; open questions: `docs/open-questions.md`
- Operations guide, including data residency limits: `docs/operations.md`
- Threat model and security review findings: `docs/threat-model.md`; failure-injection pass: `docs/failure-injection.md`; milestone reviews: `docs/reviews/`
- Architecture diagram and call flow: `docs/architecture.md`; Devpost description draft: `docs/submission/description.md`; judge testing instructions draft: `docs/judge-instructions.md`
- Contest constraints: `docs/contest-requirements.md` (Official Rules: https://twilio.devpost.com/rules)

The repository holds no credentials, Twilio identifiers or real personal data. Test data is synthetic.

## License
Licensed under the Apache License, Version 2.0 (see LICENSE). Copyright 2026 Victor Amega (see NOTICE).
