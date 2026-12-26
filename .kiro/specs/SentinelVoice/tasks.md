# Implementation Plan

## Overview

SentinelVoice is built in milestones M0 to M5 through the coding tasks below. Each task traces to `requirements.md` (REQ), `design.md` (DES), decisions D-nn in `docs/decisions/0001-product-decisions.md`, and evidence INT-nn in `docs/integration-evidence.md`. Live, owner-run and contest delivery actions, including all of M6, are listed under Notes because they are not coding tasks.

Approved by owner 2026-12-23. Sources: `requirements.md` (REQ), `design.md` (DES), `docs/plan/full-implementation-plan.md`, decisions D-nn in `docs/decisions/0001-product-decisions.md`, evidence INT-nn in `docs/integration-evidence.md`. Team of one. Tasks run in order inside each milestone. Every task ends with: exact test command run, real result recorded in `docs/implementation-status.md`, diff reviewed. Status of every task is NOT STARTED unless checked. Toolchain chosen in T-001 (`docs/decisions/0002-toolchain.md`): `npm run typecheck`, `npm run lint`, `npm test`.

Workspace guardrails (hooks and policies in `.kiro/`, tailored 2026-12-23): milestone scope guard (`phase-scope.json`; the owner sets `currentMilestone` to M1 before T-010 and advances it at each milestone), contract-first guard (`contracts.json`), exact dependency pins with a ledger (`DEPENDENCIES.md`), shell guard (`docs/git-workflow.md`), secret scan, offline tests on save. One branch per task: `task/<task-id>-<short-name>`. `package.json` must define `typecheck`, `lint` and `test` scripts (T-010); `test` never runs live tests.

## Tasks

- [x] 1. M0 Decisions and setup (2026-12-23 to 12-27)
  - [x] 1.1 T-001: Choose and record toolchain and dependencies (TypeScript, test runner, schema library, SQL driver, HTTP framework as required by TAC)
    - Files: `docs/decisions/0002-toolchain.md`, `DEPENDENCIES.md`, `package.json`
    - Acceptance: Every dependency has an exact pin and a ledger row (version, license, scan date); `scripts/check-dependency-pins.ps1` passes; `package.json` defines `typecheck`, `lint`, `test`
    - Tests: `scripts/tests/test-check-dependency-pins.ps1`
    - External: npm registry (read)
    - Security impact: Supply chain
    - _Requirements: REQ §5; DES §12_
  - [x] 1.2 T-002: Git init, standard Apache-2.0 text with named holder, `.gitignore`, secret scanning config, public repo creation (needs holder name)
    - Files: `LICENSE`, `.gitignore`, `.github/`
    - Acceptance: License detected in repo About after push
    - Tests: manual check
    - External: GitHub
    - Security impact: No secrets committed
    - _Requirements: REQ §8; contest H7; D-15_
  - [x] 1.3 T-006: Approve `design.md`; add `docs/threat-model.md` outline
    - Files: `docs/threat-model.md`
    - Acceptance: Reviewed by owner
    - Tests: none
    - External: none
    - Security impact: Baseline
    - _Requirements: DES §10_

- [x] 2. M1 Offline core (12-28 to 2027-01-03)
  - [x] 2.1 T-009: Contracts first (JSON Schema): LLM tool inputs and outputs, ticket webhook payload, handoff data (IDs only), audit event
    - Files: `contracts/schemas/llm-tools.schema.json`, `ticket-webhook.schema.json`, `handoff-data.schema.json`, `audit-event.schema.json`, `tests/contracts/schemas.test.ts`
    - Acceptance: Schemas validate fixture samples; no personal data fields in handoff and audit schemas
    - Tests: schema fixture tests
    - External: none
    - Security impact: Data minimization
    - _Requirements: REQ §5, §4.4; DES §6, §7; D-01_
  - [x] 2.2 T-010: Project skeleton, config loader with validation, error taxonomy, `ClockPort`, `IdPort`
    - Files: `src/config/`, `src/errors/`, `src/ports/`
    - Acceptance: Invalid config fails at start with field path, no stack trace
    - Tests: unit
    - External: none
    - Security impact: Config validation
    - _Requirements: REQ §4.6; DES §2_
  - [x] 2.3 T-011: Structured logger with redaction and correlation ID propagation
    - Files: `src/observability/log.ts`
    - Acceptance: One correlation ID in every record; phone, ID, transcript text never logged
    - Tests: unit, log-scan test
    - External: none
    - Security impact: No PII in logs
    - _Requirements: REQ §4.6 FR-14; DES §9_
  - [x] 2.4 T-012: `TenantContext`, tenant config model, resolver port
    - Files: `src/tenancy/`
    - Acceptance: No repository function compiles without a context
    - Tests: unit
    - External: none
    - Security impact: Tenant isolation
    - _Requirements: REQ §4.5; DES §4_
  - [x] 2.5 T-013: Slot schemas and validators
    - Files: `src/domain/slots.ts`
    - Acceptance: Rejects missing, out-of-range, extra fields
    - Tests: unit
    - External: none
    - Security impact: Input validation
    - _Requirements: REQ §4.1 FR-02; DES §7_
  - [x] 2.6 T-014: Severity rules engine and matrix loader (versioned JSON)
    - Files: `src/domain/severity.ts`, `fixtures/matrix-demo.json`
    - Acceptance: Rules result authoritative; LLM cannot lower; discrepancy flag set
    - Tests: table-driven unit
    - External: none
    - Security impact: Safety logic
    - _Requirements: REQ §4.3; D-02_
  - [x] 2.7 T-015: Escalation decision (pure)
    - Files: `src/domain/escalation.ts`
    - Acceptance: S1 always escalates; same input gives same output
    - Tests: unit, property
    - External: none
    - Security impact: Deterministic path
    - _Requirements: REQ §4.3, §6 Human Handoff_
  - [x] 2.8 T-016: RBAC policy (deny by default)
    - Files: `src/domain/rbac.ts`
    - Acceptance: Role by action matrix fully covered
    - Tests: matrix test
    - External: none
    - Security impact: AuthZ
    - _Requirements: REQ §4.5, §6 RBAC_
  - [x] 2.9 T-017: Redaction patterns (names via directory, phones, emails, IDs)
    - Files: `src/domain/redact.ts`
    - Acceptance: Redaction applied before any persistence port call
    - Tests: unit, fuzz
    - External: none
    - Security impact: Privacy
    - _Requirements: D-04_
  - [x] 2.10 T-018: Call state machine (table-driven)
    - Files: `src/orchestrator/fsm.ts`
    - Acceptance: Every listed transition passes; every unlisted pair throws
    - Tests: table-driven
    - External: none
    - Security impact: Reject invalid transitions
    - _Requirements: DES §3_
  - [x] 2.11 T-019: Fakes: Twilio events replay, LLM, identity, ticketing, audit, notifier
    - Files: `src/adapters/fakes/`
    - Acceptance: Fault injection switches exist
    - Tests: unit
    - External: none
    - Security impact: none
    - _Requirements: DES §11_
  - [x] 2.12 T-019a: Shared session store port (call state, rate counters, reconnect state) with fake and Redis-compatible adapter
    - Files: `src/ports/session-store.ts`, `src/adapters/session/`
    - Acceptance: State survives handler restart; reconnect restores state
    - Tests: unit, integration
    - External: none (Redis opt-in)
    - Security impact: Tenant-keyed
    - _Requirements: D-13, D-16; DES §12_
  - [x] 2.13 T-020: Postgres schema, migrations, RLS policies, repositories
    - Files: `db/migrations/`, `src/persistence/`
    - Acceptance: Tenant A cannot read or write tenant B through any repository or raw query with wrong setting
    - Tests: integration against local DB
    - External: local PostgreSQL
    - Security impact: RLS
    - _Requirements: REQ §6 Multi-tenancy; DES §5_
  - [x] 2.14 T-021: Idempotency store and event dedupe
    - Files: `src/persistence/idempotency.ts`
    - Acceptance: Duplicate key returns the original result
    - Tests: unit, integration
    - External: local DB
    - Security impact: Duplicates
    - _Requirements: REQ §6 Idempotency FR-20_
  - [x] 2.15 T-022: Hash-chained audit store, insert-only role, verifier CLI
    - Files: `src/persistence/audit.ts`, `scripts/verify-audit.ts`
    - Acceptance: Tamper, gap and reorder detected; no personal data in payloads
    - Tests: unit, integration
    - External: local DB
    - Security impact: Tamper evidence
    - _Requirements: REQ §4.4 FR-10; D-06_
  - [x] 2.16 T-023: Orchestrator: consent, auth with lockout, collect, confirm, finalize using fakes
    - Files: `src/orchestrator/`
    - Acceptance: Scripted full call yields report, ticket, audit entries; lockout after 3
    - Tests: scripted E2E on fakes
    - External: none
    - Security impact: Auth and consent
    - _Requirements: REQ §4.1, §4.2; D-03, D-04_
  - [x] 2.17 T-024: LLM tool layer: schemas, allowlist, injection corpus
    - Files: `src/orchestrator/tools.ts`, `tests/injection/`
    - Acceptance: Model cannot set tenant, role, call ID, ticket target; invalid output never reaches side effects
    - Tests: unit
    - External: none
    - Security impact: Untrusted LLM
    - _Requirements: REQ §5 FR-22; DES §7_
  - [x] 2.18 T-025: CI pipeline: lint, typecheck, tests, secret scan, dependency scan
    - Files: `.github/workflows/ci.yml`
    - Acceptance: CI green with no network calls in tests
    - Tests: CI run
    - External: GitHub
    - Security impact: Pipeline
    - _Requirements: REQ §6 CI/CD_
  - [x] 2.19 T-026: M1 gate review
    - Files: `docs/implementation-status.md`
    - Acceptance: Results and commands recorded
    - Tests: all
    - External: none
    - Security impact: none
    - _Requirements: plan §4_

- [ ] 3. M2 First live call (01-04 to 01-09)
  - [x] 3.1 T-029: Contracts first for ingress: OpenAPI for the TAC routes we expose (`/twiml`, `/webhook`, callback) and AsyncAPI for the Conversation Relay WebSocket message subset we use (setup, prompt, DTMF, text, end, config). Only documented shapes; undocumented ones marked UNVERIFIED
    - Files: `contracts/openapi/ingress.json`, `contracts/asyncapi/conversation-relay.json`
    - Acceptance: Every field cites an evidence row or is marked UNVERIFIED
    - Tests: contract lint if tool chosen in T-001, else manual review
    - External: none
    - Security impact: Input validation
    - _Requirements: REQ §5; INT-05, INT-06, INT-11, INT-12_
  - [x] 3.2 T-031: TAC server integration with signature validation and tenant resolution via `getTAC`
    - Files: `src/ingress/`
    - Acceptance: Bad or missing signature rejected; unknown SID gets 403
    - Tests: fixture tests with signed payloads
    - External: Twilio SDK
    - Security impact: Spoofing
    - _Requirements: REQ §6 Security, §4.5; INT-03, INT-09_
  - [x] 3.3 T-032: Conversation Relay settings: barge-in, DTMF, reconnect, call duration cap
    - Files: `src/ingress/relay-config.ts`
    - Acceptance: Out-of-range values rejected at load; generated config asserted
    - Tests: unit
    - External: none
    - Security impact: Config safety
    - _Requirements: REQ §4.1 FR-03/04; INT-06, INT-12_
  - [x] 3.4 T-034: OpenAI adapter with timeouts, per-tenant key by reference
    - Files: `src/adapters/llm/openai.ts`
    - Acceptance: Adapter passes the same tests as the fake
    - Tests: contract tests on fake server
    - External: OpenAI (opt-in live)
    - Security impact: Key handling
    - _Requirements: REQ §5; D-08_
  - [x] 3.5 T-035: DTMF and voice ID capture, low-confidence switching
    - Files: `src/ingress/input.ts`
    - Acceptance: DTMF mode switches after N low-confidence turns
    - Tests: scripted
    - External: none
    - Security impact: Auth input
    - _Requirements: REQ §4.2_
  - [x] 3.6 T-037: Abuse controls v1: per-caller limits, concurrency and duration caps, blocklist
    - Files: `src/abuse/`
    - Acceptance: Limits enforced before session creation
    - Tests: unit, integration
    - External: local DB
    - Security impact: Toll fraud
    - _Requirements: REQ §6 FR-19; D-03, D-14_

- [ ] 4. M3 Escalation and integrations (01-08 to 01-14)
  - [x] 4.1 T-040: Handoff executor: `end` message, `<Connect action>` handler, `<Dial>` with whisper, failure fallbacks
    - Files: `src/orchestrator/handoff.ts`
    - Acceptance: Critical call reaches responder phone with whisper; failure path tested
    - Tests: scripted; live opt-in
    - External: Twilio
    - Security impact: No sensitive data in `handoffData`
    - _Requirements: REQ §4.3 FR-08; D-01_
  - [x] 4.2 T-041: Responder notifier (dashboard record and webhook)
    - Files: `src/adapters/notifier/`
    - Acceptance: Responder record created before dial
    - Tests: unit
    - External: none
    - Security impact: Data minimization
    - _Requirements: REQ §3 Priya_
  - [x] 4.3 T-042: Webhook ticket adapter with retry and dead letter
    - Files: `src/adapters/ticketing/webhook.ts`
    - Acceptance: Same call retried gives one ticket; timeout then retry gives one
    - Tests: unit, integration
    - External: local test server
    - Security impact: Idempotency
    - _Requirements: REQ §4.4 FR-09_
  - [x] 4.4 T-043: ServiceNow and JSM adapters against mock servers
    - Files: `src/adapters/ticketing/servicenow.ts`, `jsm.ts`
    - Acceptance: Contract tests pass; labeled MOCKED in docs
    - Tests: contract tests
    - External: none (live UNVERIFIED)
    - Security impact: Credential handling
    - _Requirements: REQ §4.4; D-09_
  - [x] 4.5 T-044: Retention jobs and personal-data deletion function
    - Files: `src/persistence/retention.ts`
    - Acceptance: Expired data removed; chain still verifies
    - Tests: integration
    - External: local DB
    - Security impact: Privacy
    - _Requirements: REQ §6 Audit; D-05_
  - [x] 4.6 T-045: S3 sealed segment export with Object Lock config
    - Files: `src/persistence/seal.ts`, `infra/s3.tf` (`infra/s3.tf` moved to T-055 by the owner, 2026-12-26)
    - Acceptance: Segment hash matches DB chain; immutability claimed only after bucket check
    - Tests: unit; live opt-in
    - External: AWS
    - Security impact: Retention lock
    - _Requirements: REQ §4.4; D-06; INT-22_
  - [ ] 4.7 T-046: Region mapping and residency guard
    - Files: `src/tenancy/region.ts`
    - Acceptance: Cross-region call without opt-in rejected
    - Tests: unit
    - External: none
    - Security impact: Residency
    - _Requirements: REQ §6 Data Residency; D-07_
  - [ ] 4.8 T-047: Secrets adapter (vault reference resolution)
    - Files: `src/adapters/secrets/`
    - Acceptance: No secret values in config, logs or errors
    - Tests: unit
    - External: AWS (opt-in)
    - Security impact: Secrets
    - _Requirements: REQ §6 Security_
  - [ ] 4.9 T-048: Biometric port and labeled stub
    - Files: `src/ports/biometric.ts`, `src/adapters/biometric/stub.ts`
    - Acceptance: Stub clearly labeled in docs and responses
    - Tests: unit
    - External: none
    - Security impact: Honest labeling
    - _Requirements: REQ §4.2; D-12_
  - [ ] 4.10 T-049: Anthropic and Gemini adapters (if time)
    - Files: `src/adapters/llm/`
    - Acceptance: Same contract tests as T-034
    - Tests: contract
    - External: opt-in
    - Security impact: Key handling
    - _Requirements: REQ §5_

- [ ] 5. M4 Admin, observability, IaC (01-12 to 01-18)
  - [ ] 5.1 T-049a: Contract first for the admin API (OpenAPI): tickets, audit view and verify, export, tenant config, users and roles
    - Files: `contracts/openapi/admin.yaml`
    - Acceptance: Each operation lists the roles allowed
    - Tests: contract lint or manual review
    - External: none
    - Security impact: AuthZ design
    - _Requirements: REQ §4.5; DES §4_
  - [ ] 5.2 T-050: Admin API with RBAC enforcement on every route
    - Files: `src/admin/api/`
    - Acceptance: Unauthorized and cross-tenant calls denied
    - Tests: route matrix tests
    - External: none
    - Security impact: AuthZ
    - _Requirements: REQ §4.5_
  - [ ] 5.3 T-051: SSO: OIDC and SAML login mapped to tenant and role
    - Files: `src/admin/sso/`
    - Acceptance: Fake IdP and synthetic assertions pass; invalid assertions fail
    - Tests: unit, integration
    - External: none (real IdP UNVERIFIED)
    - Security impact: Session security
    - _Requirements: REQ §4.5 FR-13; D-12_
  - [ ] 5.4 T-052: Dashboard UI: tickets, audit with verify, export, tenant config, retention
    - Files: `src/admin/ui/`
    - Acceptance: Shows live ticket and audit trail for a synthetic call
    - Tests: UI tests
    - External: none
    - Security impact: XSS and CSRF controls
    - _Requirements: REQ §3, §7_
  - [ ] 5.5 T-053: OpenTelemetry spans for every lifecycle stage
    - Files: `src/observability/trace.ts`
    - Acceptance: Span test per stage
    - Tests: unit
    - External: none
    - Security impact: No PII in spans
    - _Requirements: REQ §4.6 FR-15_
  - [ ] 5.6 T-054: Prometheus metrics and alert rule files
    - Files: `src/observability/metrics.ts`, `ops/alerts.yml`
    - Acceptance: Metric names and rules validated
    - Tests: unit
    - External: none
    - Security impact: Internal-only endpoint
    - _Requirements: REQ §6; D-11_
  - [ ] 5.7 T-055: Terraform for Twilio and AWS resources; `terraform validate` in CI
    - Files: `infra/`
    - Acceptance: Validation passes; plan has no secrets
    - Tests: CI
    - External: Terraform
    - Security impact: Least privilege
    - _Requirements: REQ §6 CI/CD IaC; INT-23_
  - [ ] 5.8 T-056: Export function (CSV and JSON) with audit record
    - Files: `src/admin/export.ts`
    - Acceptance: Export logged; tenant-scoped
    - Tests: unit
    - External: none
    - Security impact: Data egress
    - _Requirements: REQ §4.5_

- [ ] 6. M5 Hardening and measurement (01-17 to 01-21)
  - [ ] 6.1 T-060: Latency measurement harness and SLO report
    - Files: `scripts/measure/`, `docs/slo-results.md`
    - Acceptance: Results with method, sample size, date
    - Tests: live opt-in
    - External: Twilio, LLM
    - Security impact: none
    - _Requirements: REQ §4.6; D-11_
  - [ ] 6.2 T-061: Security review against `docs/threat-model.md`
    - Files: `docs/threat-model.md`
    - Acceptance: Findings fixed or listed
    - Tests: all
    - External: none
    - Security impact: All
    - _Requirements: REQ §6_
  - [ ] 6.3 T-062: Failure-injection pass: drops, duplicates, timeouts, partial states
    - Files: `tests/failure/`
    - Acceptance: All listed scenarios covered
    - Tests: automated
    - External: none
    - Security impact: Resilience
    - _Requirements: AGENTS rules 40_

## Task Dependency Graph

Each line names a task (number and ID) and the tasks it depends on. Tasks with no dependencies can start first. Across milestones, the milestone scope guard (`.kiro/policies/phase-scope.json`) also enforces milestone order. The JSON block groups the tasks into waves: a wave starts only after every earlier wave is complete, and tasks inside one wave have no dependency on each other. Waves also respect milestone order.

- 1.1 (T-001): no dependencies
- 1.2 (T-002): no dependencies
- 1.3 (T-006): no dependencies
- 2.1 (T-009): depends on 1.1 (T-001)
- 2.2 (T-010): depends on 1.1 (T-001)
- 2.3 (T-011): depends on 2.2 (T-010)
- 2.4 (T-012): depends on 2.2 (T-010)
- 2.5 (T-013): depends on 2.2 (T-010)
- 2.6 (T-014): depends on 2.5 (T-013)
- 2.7 (T-015): depends on 2.6 (T-014)
- 2.8 (T-016): depends on 2.2 (T-010)
- 2.9 (T-017): depends on 2.5 (T-013)
- 2.10 (T-018): depends on 2.2 (T-010)
- 2.11 (T-019): depends on 2.1 (T-009), 2.2 (T-010)
- 2.12 (T-019a): depends on 2.4 (T-012)
- 2.13 (T-020): depends on 2.4 (T-012)
- 2.14 (T-021): depends on 2.13 (T-020)
- 2.15 (T-022): depends on 2.1 (T-009), 2.13 (T-020)
- 2.16 (T-023): depends on 2.6 (T-014), 2.7 (T-015), 2.9 (T-017), 2.10 (T-018), 2.11 (T-019), 2.12 (T-019a), 2.14 (T-021), 2.15 (T-022)
- 2.17 (T-024): depends on 2.1 (T-009), 2.5 (T-013), 2.11 (T-019)
- 2.18 (T-025): depends on 2.2 (T-010)
- 2.19 (T-026): depends on 2.3 (T-011), 2.8 (T-016), 2.16 (T-023), 2.17 (T-024), 2.18 (T-025)
- 3.1 (T-029): depends on 2.1 (T-009)
- 3.2 (T-031): depends on 2.16 (T-023), 3.1 (T-029)
- 3.3 (T-032): depends on 3.2 (T-031)
- 3.4 (T-034): depends on 2.17 (T-024)
- 3.5 (T-035): depends on 3.2 (T-031)
- 3.6 (T-037): depends on 2.12 (T-019a), 2.13 (T-020)
- 4.1 (T-040): depends on 2.7 (T-015), 3.2 (T-031)
- 4.2 (T-041): depends on 2.4 (T-012)
- 4.3 (T-042): depends on 2.1 (T-009), 2.14 (T-021)
- 4.4 (T-043): depends on 4.3 (T-042)
- 4.5 (T-044): depends on 2.15 (T-022)
- 4.6 (T-045): depends on 2.15 (T-022)
- 4.7 (T-046): depends on 2.4 (T-012)
- 4.8 (T-047): depends on 2.2 (T-010)
- 4.9 (T-048): depends on 2.2 (T-010)
- 4.10 (T-049): depends on 3.4 (T-034)
- 5.1 (T-049a): depends on 2.8 (T-016)
- 5.2 (T-050): depends on 5.1 (T-049a), 2.13 (T-020)
- 5.3 (T-051): depends on 5.2 (T-050)
- 5.4 (T-052): depends on 5.2 (T-050), 5.3 (T-051)
- 5.5 (T-053): depends on 2.3 (T-011)
- 5.6 (T-054): depends on 5.5 (T-053)
- 5.7 (T-055): depends on 1.1 (T-001)
- 5.8 (T-056): depends on 5.2 (T-050)
- 6.1 (T-060): depends on 3.3 (T-032), 5.6 (T-054)
- 6.2 (T-061): depends on 4.1 (T-040), 4.5 (T-044), 5.3 (T-051), 5.4 (T-052)
- 6.3 (T-062): depends on 2.16 (T-023), 3.2 (T-031), 4.3 (T-042)

```json
{
  "waves": [
    { "id": 1, "tasks": ["1.1", "1.2", "1.3"] },
    { "id": 2, "tasks": ["2.1", "2.2"] },
    { "id": 3, "tasks": ["2.3", "2.4", "2.5", "2.8", "2.10", "2.11", "2.18"] },
    { "id": 4, "tasks": ["2.6", "2.9", "2.12", "2.13", "2.17"] },
    { "id": 5, "tasks": ["2.7", "2.14", "2.15"] },
    { "id": 6, "tasks": ["2.16"] },
    { "id": 7, "tasks": ["2.19"] },
    { "id": 8, "tasks": ["3.1", "3.4", "3.6"] },
    { "id": 9, "tasks": ["3.2"] },
    { "id": 10, "tasks": ["3.3", "3.5"] },
    { "id": 11, "tasks": ["4.1", "4.2", "4.3", "4.5", "4.6", "4.7", "4.8", "4.9", "4.10"] },
    { "id": 12, "tasks": ["4.4"] },
    { "id": 13, "tasks": ["5.1", "5.5", "5.7"] },
    { "id": 14, "tasks": ["5.2", "5.6"] },
    { "id": 15, "tasks": ["5.3", "5.8"] },
    { "id": 16, "tasks": ["5.4"] },
    { "id": 17, "tasks": ["6.1", "6.2", "6.3"] }
  ]
}
```

## Notes

### Contingency

If a milestone slips by more than two days, remaining tasks in the later milestones are done in the order listed; any task not finished and tested by the freeze (2027-01-21 features, 2027-01-23 docs) is labeled PLANNED in docs and not shown in the video.

### Live, owner-run and delivery actions (not coding tasks)

These need a live Twilio account, spend, publishing, or the owner. They are plain bullets so the task runner does not offer to start them. Each needs the owner's approval before any live call or spend (rule 00).

- T-003 (M0): Request Twilio promo code; confirm what is covered after $25; confirm pricing from Twilio's own page
  - Files: `docs/integration-evidence.md`
  - Acceptance: Evidence entry with URL and date
  - Tests: none
  - External: Twilio
  - Security impact: Cost control
  - Requirements: OQ-28; contest
- T-004 (M0): Hosting decision recorded: Vercel (D-16); owner states budget and database and Redis choice (OQ-34)
  - Files: `docs/decisions/0001-product-decisions.md`
  - Acceptance: Choices recorded with approver
  - Tests: none
  - External: Vercel
  - Security impact: Network exposure
  - Requirements: OQ-33; DES §12
- T-004a (M0): Spike on a Vercel preview deployment: TAC server (or direct Conversation Relay WebSocket handler) runs; max duration vs 5-minute cap; reconnect to another instance restores call state; cost per minute of open socket
  - Files: `docs/integration-evidence.md`
  - Acceptance: Each of the three conditions recorded as pass or fail with date
  - Tests: preview deployment, opt-in
  - External: Vercel, Twilio (needs the account; may need to follow T-003)
  - Security impact: Public endpoint, signature validation on
  - Requirements: D-16; INT-12, INT-13, INT-27
- T-005 (M0): Read remaining Official Rules text and Twilio terms; record findings
  - Files: `docs/contest-requirements.md`
  - Acceptance: Unread items closed or listed
  - Tests: none
  - External: web
  - Security impact: none
  - Requirements: OQ-25
- T-030 (M2): Twilio account setup, one subaccount for a demo tenant, number purchase (needs owner approval before any spend)
  - Files: `docs/operations.md` (no credentials)
  - Acceptance: Number answers with a fixed greeting
  - Tests: manual
  - External: Twilio
  - Security impact: Credentials in vault only
  - Requirements: REQ §4.5; INT-04
- T-033 (M2): Spike: TAC without Memory, telemetry disabled; whether app code can send `end`
  - Files: `docs/integration-evidence.md`
  - Acceptance: Findings recorded with outcomes
  - Tests: live test
  - External: Twilio
  - Security impact: Privacy
  - Requirements: D-01, D-10; INT-10, INT-15, INT-17
- T-036 (M2): First live call end to end with webhook ticket on a synthetic tenant
  - Files: none
  - Acceptance: Real call creates ticket and audit chain verifies
  - Tests: live opt-in
  - External: Twilio, OpenAI
  - Security impact: Spend cap on
  - Requirements: REQ §1
- T-063 (M5): `docs/operations.md` and residency limits statement
  - Files: `docs/`
  - Acceptance: Another person can run and operate it
  - Tests: manual
  - External: none
  - Security impact: none
  - Requirements: REQ §6
- T-064 (M5): Feature freeze check: label anything unfinished PLANNED
  - Files: docs
  - Acceptance: Docs match tested reality
  - Tests: manual
  - External: none
  - Security impact: Honest claims
  - Requirements: plan §1
- T-070 (M6): Demo tenant, synthetic employees, judge instructions (credentials only in Devpost)
  - Files: `docs/judge-instructions.md` (no credentials)
  - Acceptance: A stranger can reach the demo number and complete a report
  - Tests: manual
  - External: Twilio
  - Security impact: No secrets in repo
  - Requirements: contest H4, H12; D-14
- T-071 (M6): Number protection and spend alarm live
  - Files: config
  - Acceptance: Caps verified by test calls
  - Tests: live opt-in
  - External: Twilio, cloud
  - Security impact: Abuse
  - Requirements: D-14; contest H11
- T-072 (M6): Text description including "what changed during the period"
  - Files: `docs/submission/description.md`
  - Acceptance: Matches tested features
  - Tests: manual
  - External: none
  - Security impact: Honest claims
  - Requirements: contest H5, H8
- T-073 (M6): Architecture diagram
  - Files: `docs/architecture.md`
  - Acceptance: Shows Twilio, TAC, LLM, tools, audit
  - Tests: manual
  - External: none
  - Security impact: none
  - Requirements: contest O1
- T-074 (M6): Video script and recording, no third-party marks
  - Files: `docs/submission/video-script.md`
  - Acceptance: Under 3 minutes; live call in first 10 to 15 seconds
  - Tests: manual
  - External: YouTube
  - Security impact: No secrets or real data in frame
  - Requirements: contest H9
- T-075 (M6): Submit on Devpost by 2027-01-24; verify repo license shows; keep service running to 2027-02-16
  - Files: none
  - Acceptance: Submission confirmed
  - Tests: manual
  - External: Devpost
  - Security impact: none
  - Requirements: contest H3, H7, H11
