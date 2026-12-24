# Tasks — APPROVED by owner 2026-12-23

Date: 2026-12-23. Source: `requirements.md` (REQ §n), `design.md` (DES §n), `docs/plan/full-implementation-plan.md`, decisions D-nn in `docs/decisions/0001-product-decisions.md`. Team of one. Each task is small and independently reviewable. Status of every task: NOT STARTED unless marked otherwise. Every task ends with: exact test command run, real result recorded in `docs/implementation-status.md`, diff reviewed. Approved 2026-12-23; tasks start in order within each milestone. "Sec" is the security impact. Dependencies are decided by decision record before first use (DR). External = needs a real external system; default tests never do.

Test command placeholder `npm test` is a proposal until the toolchain is chosen in T-001.

## M0 Decisions and setup (2026-12-23 to 12-27)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-001 | Choose and record toolchain and dependencies (TypeScript, test runner, schema library, SQL driver, HTTP framework as required by TAC) | REQ §5; DES §12 | `docs/decisions/0002-toolchain.md`, `DEPENDENCIES.md` | Every dependency has pinned version, license, vulnerability scan date | none | npm registry (read) | Supply chain |
| T-002 | Git init, standard Apache-2.0 text with named holder, `.gitignore`, secret scanning config, public repo creation (needs holder name) | REQ §8; contest H7; D-15 | `LICENSE`, `.gitignore`, `.github/` | License detected in repo About after push | manual check | GitHub | No secrets committed |
| T-003 | Request Twilio promo code; confirm what is covered after $25; confirm pricing from Twilio's own page | OQ-28; contest | `docs/integration-evidence.md` | Evidence entry with URL and date | none | Twilio | Cost control |
| T-004 | Hosting decision recorded: Vercel (D-16); owner states budget and database and Redis choice (OQ-34) | OQ-33; DES §12 | `docs/decisions/0001-product-decisions.md` | Choices recorded with approver | none | Vercel | Network exposure |
| T-004a | Spike on a Vercel preview deployment: TAC server (or direct Conversation Relay WebSocket handler) runs; max duration vs 5-minute cap; reconnect to another instance restores call state; cost per minute of open socket | D-16; INT-12, INT-13, INT-27 | `docs/integration-evidence.md` | Each of the three conditions recorded as pass or fail with date | preview deployment, opt-in | Vercel, Twilio (needs the account; may need to follow T-003) | Public endpoint, signature validation on |
| T-005 | Read remaining Official Rules text and Twilio terms; record findings | OQ-25 | `docs/contest-requirements.md` | Unread items closed or listed | none | web | none |
| T-006 | Approve `design.md`; add `docs/threat-model.md` outline | DES §10 | `docs/threat-model.md` | Reviewed by owner | none | none | Baseline |

## M1 Offline core (12-28 to 2027-01-03)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-010 | Project skeleton, config loader with validation, error taxonomy, `ClockPort`, `IdPort` | REQ §4.6; DES §2 | `src/config/`, `src/errors/`, `src/ports/` | Invalid config fails at start with field path, no stack trace | unit | none | Config validation |
| T-011 | Structured logger with redaction and correlation ID propagation | REQ §4.6 FR-14; DES §9 | `src/observability/log.ts` | One correlation ID in every record; phone, ID, transcript text never logged | unit, log-scan test | none | No PII in logs |
| T-012 | `TenantContext`, tenant config model, resolver port | REQ §4.5; DES §4 | `src/tenancy/` | No repository function compiles without a context | unit | none | Tenant isolation |
| T-013 | Slot schemas and validators | REQ §4.1 FR-02; DES §7 | `src/domain/slots.ts` | Rejects missing, out-of-range, extra fields | unit | none | Input validation |
| T-014 | Severity rules engine and matrix loader (versioned JSON) | REQ §4.3; D-02 | `src/domain/severity.ts`, `fixtures/matrix-demo.json` | Rules result authoritative; LLM cannot lower; discrepancy flag set | table-driven unit | none | Safety logic |
| T-015 | Escalation decision (pure) | REQ §4.3, §6 Human Handoff | `src/domain/escalation.ts` | S1 always escalates; same input gives same output | unit, property | none | Deterministic path |
| T-016 | RBAC policy (deny by default) | REQ §4.5, §6 RBAC | `src/domain/rbac.ts` | Role by action matrix fully covered | matrix test | none | AuthZ |
| T-017 | Redaction patterns (names via directory, phones, emails, IDs) | D-04 | `src/domain/redact.ts` | Redaction applied before any persistence port call | unit, fuzz | none | Privacy |
| T-018 | Call state machine (table-driven) | DES §3 | `src/orchestrator/fsm.ts` | Every listed transition passes; every unlisted pair throws | table-driven | none | Reject invalid transitions |
| T-019 | Fakes: Twilio events replay, LLM, identity, ticketing, audit, notifier | DES §11 | `src/adapters/fakes/` | Fault injection switches exist | unit | none | none |
| T-019a | Shared session store port (call state, rate counters, reconnect state) with fake and Redis-compatible adapter | D-13, D-16; DES §12 | `src/ports/session-store.ts`, `src/adapters/session/` | State survives handler restart; reconnect restores state | unit, integration | none (Redis opt-in) | Tenant-keyed |
| T-020 | Postgres schema, migrations, RLS policies, repositories | REQ §6 Multi-tenancy; DES §5 | `db/migrations/`, `src/persistence/` | Tenant A cannot read or write tenant B through any repository or raw query with wrong setting | integration against local DB | local PostgreSQL | RLS |
| T-021 | Idempotency store and event dedupe | REQ §6 Idempotency FR-20 | `src/persistence/idempotency.ts` | Duplicate key returns the original result | unit, integration | local DB | Duplicates |
| T-022 | Hash-chained audit store, insert-only role, verifier CLI | REQ §4.4 FR-10; D-06 | `src/persistence/audit.ts`, `scripts/verify-audit.ts` | Tamper, gap and reorder detected; no personal data in payloads | unit, integration | local DB | Tamper evidence |
| T-023 | Orchestrator: consent, auth with lockout, collect, confirm, finalize using fakes | REQ §4.1, §4.2; D-03, D-04 | `src/orchestrator/` | Scripted full call yields report, ticket, audit entries; lockout after 3 | scripted E2E on fakes | none | Auth and consent |
| T-024 | LLM tool layer: schemas, allowlist, injection corpus | REQ §5 FR-22; DES §7 | `src/orchestrator/tools.ts`, `tests/injection/` | Model cannot set tenant, role, call ID, ticket target; invalid output never reaches side effects | unit | none | Untrusted LLM |
| T-025 | CI pipeline: lint, typecheck, tests, secret scan, dependency scan | REQ §6 CI/CD | `.github/workflows/ci.yml` | CI green with no network calls in tests | CI run | GitHub | Pipeline |
| T-026 | M1 gate review | plan §4 | `docs/implementation-status.md` | Results and commands recorded | all | none | none |

## M2 First live call (01-04 to 01-09)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-030 | Twilio account setup, one subaccount for a demo tenant, number purchase (needs owner approval before any spend) | REQ §4.5; INT-04 | `docs/operations.md` (no credentials) | Number answers with a fixed greeting | manual | Twilio | Credentials in vault only |
| T-031 | TAC server integration with signature validation and tenant resolution via `getTAC` | REQ §6 Security, §4.5; INT-03, INT-09 | `src/ingress/` | Bad or missing signature rejected; unknown SID gets 403 | fixture tests with signed payloads | Twilio SDK | Spoofing |
| T-032 | Conversation Relay settings: barge-in, DTMF, reconnect, call duration cap | REQ §4.1 FR-03/04; INT-06, INT-12 | `src/ingress/relay-config.ts` | Out-of-range values rejected at load; generated config asserted | unit | none | Config safety |
| T-033 | Spike: TAC without Memory, telemetry disabled; whether app code can send `end` | D-01, D-10; INT-10, INT-15, INT-17 | `docs/integration-evidence.md` | Findings recorded with outcomes | live test | Twilio | Privacy |
| T-034 | OpenAI adapter with timeouts, per-tenant key by reference | REQ §5; D-08 | `src/adapters/llm/openai.ts` | Adapter passes the same tests as the fake | contract tests on fake server | OpenAI (opt-in live) | Key handling |
| T-035 | DTMF and voice ID capture, low-confidence switching | REQ §4.2 | `src/ingress/input.ts` | DTMF mode switches after N low-confidence turns | scripted | none | Auth input |
| T-036 | First live call end to end with webhook ticket on a synthetic tenant | REQ §1 | none | Real call creates ticket and audit chain verifies | live opt-in | Twilio, OpenAI | Spend cap on |
| T-037 | Abuse controls v1: per-caller limits, concurrency and duration caps, blocklist | REQ §6 FR-19; D-03, D-14 | `src/abuse/` | Limits enforced before session creation | unit, integration | local DB | Toll fraud |

## M3 Escalation and integrations (01-08 to 01-14)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-040 | Handoff executor: `end` message, `<Connect action>` handler, `<Dial>` with whisper, failure fallbacks | REQ §4.3 FR-08; D-01 | `src/orchestrator/handoff.ts` | Critical call reaches responder phone with whisper; failure path tested | scripted; live opt-in | Twilio | No sensitive data in `handoffData` |
| T-041 | Responder notifier (dashboard record and webhook) | REQ §3 Priya | `src/adapters/notifier/` | Responder record created before dial | unit | none | Data minimization |
| T-042 | Webhook ticket adapter with retry and dead letter | REQ §4.4 FR-09 | `src/adapters/ticketing/webhook.ts` | Same call retried gives one ticket; timeout then retry gives one | unit, integration | local test server | Idempotency |
| T-043 | ServiceNow and JSM adapters against mock servers | REQ §4.4; D-09 | `src/adapters/ticketing/servicenow.ts`, `jsm.ts` | Contract tests pass; labeled MOCKED in docs | contract tests | none (live UNVERIFIED) | Credential handling |
| T-044 | Retention jobs and personal-data deletion function | REQ §6 Audit; D-05 | `src/persistence/retention.ts` | Expired data removed; chain still verifies | integration | local DB | Privacy |
| T-045 | S3 sealed segment export with Object Lock config | REQ §4.4; D-06; INT-22 | `src/persistence/seal.ts`, `infra/s3.tf` | Segment hash matches DB chain; immutability claimed only after bucket check | unit; live opt-in | AWS | Retention lock |
| T-046 | Region mapping and residency guard | REQ §6 Data Residency; D-07 | `src/tenancy/region.ts` | Cross-region call without opt-in rejected | unit | none | Residency |
| T-047 | Secrets adapter (vault reference resolution) | REQ §6 Security | `src/adapters/secrets/` | No secret values in config, logs or errors | unit | AWS (opt-in) | Secrets |
| T-048 | Biometric port and labeled stub | REQ §4.2; D-12 | `src/ports/biometric.ts`, `src/adapters/biometric/stub.ts` | Stub clearly labeled in docs and responses | unit | none | Honest labeling |
| T-049 | Anthropic and Gemini adapters (if time) | REQ §5 | `src/adapters/llm/` | Same contract tests as T-034 | contract | opt-in | Key handling |

## M4 Admin, observability, IaC (01-12 to 01-18)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-050 | Admin API with RBAC enforcement on every route | REQ §4.5 | `src/admin/api/` | Unauthorized and cross-tenant calls denied | route matrix tests | none | AuthZ |
| T-051 | SSO: OIDC and SAML login mapped to tenant and role | REQ §4.5 FR-13; D-12 | `src/admin/sso/` | Fake IdP and synthetic assertions pass; invalid assertions fail | unit, integration | none (real IdP UNVERIFIED) | Session security |
| T-052 | Dashboard UI: tickets, audit with verify, export, tenant config, retention | REQ §3, §7 | `src/admin/ui/` | Shows live ticket and audit trail for a synthetic call | UI tests | none | XSS and CSRF controls |
| T-053 | OpenTelemetry spans for every lifecycle stage | REQ §4.6 FR-15 | `src/observability/trace.ts` | Span test per stage | unit | none | No PII in spans |
| T-054 | Prometheus metrics and alert rule files | REQ §6; D-11 | `src/observability/metrics.ts`, `ops/alerts.yml` | Metric names and rules validated | unit | none | Internal-only endpoint |
| T-055 | Terraform for Twilio and AWS resources; `terraform validate` in CI | REQ §6 CI/CD IaC; INT-23 | `infra/` | Validation passes; plan has no secrets | CI | Terraform | Least privilege |
| T-056 | Export function (CSV and JSON) with audit record | REQ §4.5 | `src/admin/export.ts` | Export logged; tenant-scoped | unit | none | Data egress |

## M5 Hardening and measurement (01-17 to 01-21)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-060 | Latency measurement harness and SLO report | REQ §4.6; D-11 | `scripts/measure/`, `docs/slo-results.md` | Results with method, sample size, date | live opt-in | Twilio, LLM | none |
| T-061 | Security review against `docs/threat-model.md` | REQ §6 | `docs/threat-model.md` | Findings fixed or listed | all | none | All |
| T-062 | Failure-injection pass: drops, duplicates, timeouts, partial states | AGENTS rules 40 | `tests/failure/` | All listed scenarios covered | automated | none | Resilience |
| T-063 | `docs/operations.md` and residency limits statement | REQ §6 | `docs/` | Another person can run and operate it | manual | none | none |
| T-064 | Feature freeze check: label anything unfinished PLANNED | plan §1 | docs | Docs match tested reality | manual | none | Honest claims |

## M6 Contest delivery (01-19 to 01-24)
| ID | Task | Cites | Files | Acceptance | Tests | External | Sec |
|---|---|---|---|---|---|---|---|
| T-070 | Demo tenant, synthetic employees, judge instructions (credentials only in Devpost) | contest H4, H12; D-14 | `docs/judge-instructions.md` (no credentials) | A stranger can reach the demo number and complete a report | manual | Twilio | No secrets in repo |
| T-071 | Number protection and spend alarm live | D-14; contest H11 | config | Caps verified by test calls | live opt-in | Twilio, cloud | Abuse |
| T-072 | Text description including "what changed during the period" | contest H5, H8 | `docs/submission/description.md` | Matches tested features | manual | none | Honest claims |
| T-073 | Architecture diagram | contest O1 | `docs/architecture.md` | Shows Twilio, TAC, LLM, tools, audit | manual | none | none |
| T-074 | Video script and recording, no third-party marks | contest H9 | `docs/submission/video-script.md` | Under 3 minutes; live call in first 10 to 15 seconds | manual | YouTube | No secrets or real data in frame |
| T-075 | Submit on Devpost by 2027-01-24; verify repo license shows; keep service running to 2027-02-16 | contest H3, H7, H11 | none | Submission confirmed | manual | Devpost | none |

## Contingency
If a milestone slips by more than two days, remaining tasks in the later milestones are done in the order listed; any task not finished and tested by the freeze (2027-01-21 features, 2027-01-23 docs) is labeled PLANNED in docs and not shown in the video.
