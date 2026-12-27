# SentinelVoice: Voice-Activated Incident & Compliance Reporting Hotline

A multi-tenant, voice-first hotline where field workers phone in safety incidents. The call is handled by a real-time voice agent built on Twilio Agent Connect and Conversation Relay. It authenticates the caller, collects a structured report, decides severity with deterministic rules, escalates critical incidents to a human responder, creates a ticket and keeps a tamper-evident audit trail. Entered in the Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent).

## Status (2026-12-26)

Work in progress. Milestones M0 to M3 are built and tested offline. **No live phone call has been made yet**: Conversation Relay is not available on Twilio trial accounts, so the live steps wait for an account upgrade. Nothing below has been run against a real Twilio call, a real LLM or a real external system unless it says so.

Labels used here (contest rule: everything shown must be implemented and tested; anything else is labeled):
- **Tested offline**: implemented and tested with fakes, local servers and a local PostgreSQL; not yet run live.
- **MOCKED**: adapter tested only against a mocked provider; never called against the real service.
- **STUB**: placeholder that does nothing real.
- **PLANNED**: not built yet.

| Capability | Status | Notes |
|---|---|---|
| Call intake on Agent Connect and Conversation Relay, Twilio signature checks on every request | Tested offline | Signed loopback tests on the TAC SDK 2.8.0 server; behavior on a real call UNVERIFIED |
| Consent prompt, employee ID by speech or keypad, lockout | Tested offline | |
| Report collection through LLM tool calls, validated before use | Tested offline | OpenAI-compatible adapter (OpenAI or OpenRouter) against a local fake API; not called live |
| Deterministic severity rules and escalation | Tested offline | The model never decides severity |
| Responder handoff: `<Dial>` with a whisper, failure fallback, responder notice | Tested offline | Not tried on a call, so a "warm transfer" is not claimed |
| Webhook ticketing with durable retry and one ticket per report | Tested offline | Local ticket receiver and PostgreSQL |
| ServiceNow and Jira Service Management ticketing | MOCKED | Mock servers only |
| Hash-chained audit log and verifier | Tested offline | Tamper-evident, not immutable |
| Sealed audit export to S3 with Object Lock | MOCKED | No bucket exists; no segment is called immutable |
| Retention purge and personal-data deletion | Tested offline | Local PostgreSQL; no legal compliance is claimed |
| Data residency guard (deployment and LLM region, tenant opt-in) | Tested offline | No end-to-end residency is claimed |
| Abuse controls: blocklist, per-caller and per-tenant limits, call cap | Tested offline | |
| Secrets from environment variables | Tested offline | Used for local runs |
| Secrets from AWS Secrets Manager | MOCKED | |
| Anthropic and Gemini adapters | MOCKED | |
| Voice biometrics | STUB | Always answers "unavailable"; not used by the call flow |
| Admin API with session, CSRF and role checks on every route | Tested offline | Local PostgreSQL; exports not built yet |
| Dashboard sign-in with OIDC and SAML | Tested offline | Fake OIDC issuer and synthetic SAML responses; no real identity provider connected |
| Dashboard UI: tickets, audit trail with verification, settings, users, notices | Tested offline | Data path tested against the admin server; rendering in a real browser not checked yet; demo sign-in uses a SIMULATED local identity provider |
| Exports, metrics and tracing, Terraform | PLANNED | M4 |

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
- Threat model: `docs/threat-model.md`; milestone reviews: `docs/reviews/`
- Contest constraints: `docs/contest-requirements.md` (Official Rules: https://twilio.devpost.com/rules)

The repository holds no credentials, Twilio identifiers or real personal data. Test data is synthetic.

## License
Licensed under the Apache License, Version 2.0 (see LICENSE). Copyright 2026 Victor Amega (see NOTICE).
