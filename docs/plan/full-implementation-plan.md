# Full Implementation Plan (APPROVED by owner 2026-12-23; design and tasks approved 2026-12-23)

Date: 2026-12-23. Scope: every requirement in `.kiro/specs/SentinelVoice/requirements.md` (user decision: build the full requirement, no slice). Constraints: `docs/contest-requirements.md`. Requirement IDs (FR-nn, SLO-n) are from `docs/discovery/spec-review.md` section 1. Evidence status: `docs/integration-evidence.md`. Open decisions: `docs/open-questions.md`.

No code, dependency, cloud resource or live call exists or will be created until you approve this plan and the design.

## 1. Feasibility and how this plan handles it

- Calendar: 33 days to 2027-01-25 17:00 PT, with a promo-code freeze to 2027-01-04. Team of one (user, 2026-12-23); daily hours are unknown (OQ-32), so the schedule below is not yet sized. The full requirement lists about 22 functional areas plus 10 enterprise categories. That is a large amount of work for 33 days.
- The plan therefore does not cut scope. It orders the work so that after each milestone the system works end to end and could be submitted. If a milestone slips, the items later in the order are built last and anything not finished and tested by the code freeze is labeled PLANNED in the repo and the description, never shown in the video as working (rule 50). This is a contingency rule, not a scope decision.
- Items that depend on unverified external details (voice biometrics, ServiceNow, Jira, SSO against a real IdP, live residency) are built behind ports with local fakes first (rule 00). Live adapters are added only when evidence exists and you approve the account or cost.
- Every phase ends with exact test commands and real results in `docs/implementation-status.md`.

## 2. Proposed technology (each needs a decision record before use)

| Concern | Proposal | Evidence |
|---|---|---|
| Runtime and language | Node.js 22.13.0 or later, TypeScript, strict mode | INT-01 |
| Telephony | Twilio Agent Connect TypeScript SDK (`twilio-agent-connect`, Fastify-based `TACServer`) plus Conversation Relay | INT-01, INT-03, INT-05; versions UNVERIFIED (INT-14) |
| Webhook validation | Twilio SDK validator, not hand-written | INT-09 |
| Database | PostgreSQL with row-level security; migrations in SQL files | RLS UNVERIFIED |
| Audit | Hash-chained append-only table; periodic export of sealed segments to S3 with Object Lock | INT-22 partial |
| Secrets | Vault abstraction (`SecretsPort`); env vars only in local tests; AWS Secrets Manager or Vault adapter | UNVERIFIED |
| Observability | OpenTelemetry SDK, Prometheus metrics endpoint, structured JSON logs | UNVERIFIED |
| Dashboard | Small web UI served by the same service (server-rendered or minimal SPA) with OIDC login; SAML via a vetted library | UNVERIFIED |
| IaC | Terraform with the official `twilio/twilio` provider; AWS provider for S3 and secrets | INT-23 partial |
| CI | GitHub Actions: lint, typecheck, unit and integration tests on fakes; `terraform validate`; no live calls | |
| Tests | A TypeScript test runner (choice via decision record), property tests where useful | |

Single deployable modular monolith (steering 30). Hosting: a public HTTPS endpoint is required for Twilio webhooks and the WebSocket; host and cost are undecided (OQ-33).

## 3. Workstreams

| WS | Name | Covers | Notes |
|---|---|---|---|
| A | Foundation | Repo, license, CI, config, structured logging, correlation IDs, error taxonomy, clock and ID ports, decision records | FR-14, FR-21 (CI part) |
| B | Domain core | Slot schemas and validation, severity rules engine (tenant matrix), escalation decision, RBAC policy, call and ticket state machines | FR-02, FR-07, FR-08 (decision), FR-12, FR-22 |
| C | Persistence and audit | Tenant-scoped repositories, RLS, migrations, idempotency store, hash-chained audit with verifier, retention jobs, S3 sealed export | FR-10, FR-11, FR-17, FR-20 |
| D | Telephony ingress | TAC server, signature validation, tenant resolution via `getTAC`, Conversation Relay settings (barge-in, DTMF), reconnect, call-time limits | FR-01, FR-03, FR-04, FR-11 |
| E | Identity and auth | Employee directory port, ID by voice or DTMF, lockout, audit of attempts, biometric port with stub | FR-05, FR-06 |
| F | LLM orchestration | `LlmPort`, tool-calling for the four named tools, strict schema validation, injection defenses, provider adapters, per-tenant keys by reference | FR-02, FR-22 |
| G | Escalation and handoff | Deterministic critical path, handoff via the mechanism chosen in OQ-02/03, responder context, failure fallbacks | FR-08 |
| H | Ticketing | Webhook adapter (first), ServiceNow and JSM adapters against recorded-contract mock servers, retry and dead-letter, idempotency | FR-09, FR-20 |
| I | Multi-tenant and residency | Tenant config model, per-tenant Twilio subaccount and region mapping, region-pinned adapters, opt-in flag for cross-region | FR-11, FR-18 |
| J | Admin and compliance UI | SSO (OIDC, SAML), RBAC enforcement, ticket and audit views, export, retention and tenant config screens | FR-12, FR-13, FR-17 |
| K | Abuse protection | Per-tenant and per-caller rate limits, blocklist, concurrency and duration caps, spend alarm hook | FR-19 |
| L | Observability | OTel spans across the lifecycle, Prometheus metrics, alert rule definitions, latency measurement harness | FR-15, FR-16, SLO-1 to SLO-3 |
| M | IaC and deploy | Terraform for Twilio and AWS resources, deploy scripts, environment config | FR-21 |
| N | Contest delivery | Demo tenant and synthetic data, judge instructions, text description, architecture diagram, license and public repo, video script and recording, Devpost entry | contest H4 to H12 |

## 4. Schedule (calendar days, ordered, overlapping where independent)

Dates assume starting on approval. If approval comes later, every date shifts and the freeze dates in section 6 stay fixed.

| Milestone | Window | Work | Exit gate |
|---|---|---|---|
| M0 Decisions and setup | 2026-12-23 to 12-27 | Resolve blocking OQs; approve this plan and `design.md`; git init, license, public repo; Twilio account funding (OQ-28); hosting choice; decision records for dependencies | Approved design; repo public; account path chosen |
| M1 Offline core | 12-28 to 2027-01-03 | A, B, C (local Postgres or in-memory fake), F (fake LLM), E (fake directory), H (webhook fake) | Scripted call on fakes completes consent, auth, collect, confirm, ticket, audit; FSM and tenant isolation tests green offline |
| M2 First live call | 01-04 to 01-09 | D, live Twilio, signature validation, tenant resolution, DTMF, barge-in settings, real LLM adapter, E with real DTMF | One real call creates a ticket and audit entries for a synthetic tenant (needs approval for live use and spend) |
| M3 Escalation and integrations | 01-08 to 01-14 | G, H (all three adapters on mocks), C retention and S3 export, I (config and region logic), K | Critical call hands off; duplicate webhook retries create one ticket; rate-limit tests green |
| M4 Admin, observability, IaC | 01-12 to 01-18 | J, L, M, CI complete | Dashboard shows ticket and audit trail; RBAC matrix tests green; `terraform validate` clean; metrics emitted |
| M5 Hardening and measurement | 01-17 to 01-21 | Security review, abuse tests, latency and ticket-success measurement, tenant isolation review, docs (`operations`, threat model, residency limits) | Measured SLO numbers recorded with method; findings fixed |
| M6 Contest delivery | 01-19 to 01-24 | N: demo tenant and judge instructions, number protection, description, diagram, video script, recording, Devpost entry | Submission completed by 2027-01-24 12:00 PT |

Fixed dates: feature freeze 2027-01-21; code and docs freeze 2027-01-23; submission target 2027-01-24; deadline 2027-01-25 17:00 PT. Public number must stay protected and funded through 2027-02-16.

## 5. Requirement coverage map

| Req | Workstream | Milestone | Verification |
|---|---|---|---|
| FR-01 Conversational intake | D, F | M2 | Scripted call tests; live call |
| FR-02 Slot filling | B, F | M1 | Schema and validation tests; injection corpus |
| FR-03 Barge-in tuning | D | M2 | Generated Conversation Relay config tests; live check |
| FR-04 DTMF fallback | D, E | M2 | DTMF and low-confidence tests |
| FR-05 ID authentication | E | M1, M2 | Lockout and attempt-audit tests |
| FR-06 Voice biometrics | E | M3 | Port with a stub only until a provider is chosen (OQ-16); labeled STUB |
| FR-07 Severity triage | B | M1 | Rules override tests; LLM cannot lower severity |
| FR-08 Critical handoff | B, G | M3 | Handoff and failure-path tests; live check |
| FR-09 Ticketing | H | M1, M3 | Idempotency and retry tests; adapter contract tests on mocks |
| FR-10 Append-only audit | C | M1, M3 | Chain verify, tamper, gap tests; sealed S3 export |
| FR-11 Multi-tenancy | C, D, I | M1 to M3 | Tenant isolation matrix; Account SID routing tests |
| FR-12 RBAC | B, J | M1, M4 | Deny-by-default matrix |
| FR-13 SSO | J | M4 | OIDC against a fake IdP; SAML via library against test assertions; real IdP UNVERIFIED |
| FR-14 Logs and correlation | A | M1 | One correlation ID per call across all records |
| FR-15 OTel traces | L | M4 | Span-presence tests for each lifecycle stage |
| FR-16 Metrics and alerts | L | M4 | Metric names and alert rule files validated |
| FR-17 Retention, data-subject requests | C, J | M3, M4 | Retention job and erasure-by-reference tests (OQ-07 decision first) |
| FR-18 Residency | I | M3 | Region-selection logic tests; live residency claims limited to what INT-18 supports |
| FR-19 Rate limiting and abuse | K | M3 | Limit, blocklist and cap tests |
| FR-20 Idempotency | C, H | M1 | Duplicate-event tests; "exactly once" documented as at-least-once plus dedupe |
| FR-21 Terraform and CI | A, M | M1, M4 | `terraform validate`; CI green on fakes |
| FR-22 LLM tools and rules override | B, F | M1 | Tool allowlist, schema, injection tests |
| SLO-1 to SLO-3 | L | M5 | Measured with defined method (OQ-13); results reported as measured |
| Contest H1 to H15 | N | M6 | Checklist in `docs/contest-requirements.md` filled with evidence |

## 6. Cross-cutting rules

- Tests: deterministic fakes for Twilio, LLM, identity, ticketing, audit and clock. Cover duplicates, retries, timeouts, interruption, silence, low-confidence speech, partial states. Live tests are opt-in and excluded from default CI.
- Security gates in every PR: signature rejection, tenant isolation, RBAC denial, idempotency, audit integrity, log and fixture secret scan.
- No weakening or deleting tests to pass.
- Status docs change only from real results.
- Each milestone ends with a diff review and an update to `docs/implementation-status.md`.

## 7. Risks to the plan

| Risk | Effect | Mitigation |
|---|---|---|
| Twilio account upgrade delayed (promo freeze to 2027-01-04) | No live calls before M2 | M1 is fully offline; fund by own method (OQ-28) |
| TAC voice details differ from docs or SDK version | Rework in D and G | Early spike in M2 with narrow tests; INT-10 follow-up before M3 |
| Handoff cannot be "warm" with the documented mechanism | Spec wording not met | Decide OQ-02/03; document the exact behavior achieved |
| ServiceNow and JSM access | Adapters tested on mocks only | Label as contract-tested, not live-tested |
| SSO real IdP not available | Only fake IdP tested | Label accordingly |
| Latency above 1.2 s p95 | SLO-1 missed | Measure early in M2; report real numbers; tune turn and LLM settings |
| Public number abused or runs up cost | Spend, disqualification risk | Section K controls, spend alarm, daily review |
| Scope exceeds capacity | Unfinished features | Section 1 contingency rule; freeze dates |
| Compliance wording | Overclaims | Use "supports" language; no legal compliance claims (rule 00) |

## 8. Decisions needed before M0 can close
OQ-02/03 (handoff and who triggers), OQ-05 (authentication), OQ-06/07 (consent, retention, erasure), OQ-08/09 (audit and residency claims), OQ-10 (LLM provider), OQ-11 (ticketing order), OQ-12 (TAC telemetry and Memory), OQ-13 (SLO measurement), OQ-15 (dashboard scope), OQ-16 (biometrics provider or stub), OQ-26/29 (judge access, number protection), OQ-27 (license, repo), OQ-28 (account funding), OQ-32 (team size and hours), OQ-33 (hosting).

STOP: awaiting your approval of this plan and answers to section 8. After approval I will draft `design.md` and `tasks.md` for review; tasks will cite requirement sections, files, acceptance criteria, tests, dependencies and security impact. No implementation begins until those are approved.
