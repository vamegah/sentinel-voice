# M1 gate review (offline core)

Date: 2026-12-25. Task: T-026. Reviewer: agent; for owner sign-off. Milestone M1 per `docs/plan/full-implementation-plan.md` section 4.

## Exit criterion
"Scripted call on fakes completes consent, auth, collect, confirm, ticket, audit; FSM and tenant isolation tests green offline." **Met.** Evidence: `tests/orchestrator/call-flow.test.ts` (happy path ends Completed with a contract-valid ticket and a verified audit chain), `tests/orchestrator/fsm.test.ts`, `tests/integration/persistence.test.ts`.

## Tasks
All 18 M1 coding tasks are done: T-009, T-010, T-011, T-012, T-013, T-014, T-015, T-016, T-017, T-018, T-019, T-019a, T-020, T-021, T-022, T-023, T-024, T-025. Details and per-task results are in `docs/implementation-status.md`.

## Commands and results (2026-12-25, branch `task/T-026-m1-gate`)
| Command | Result |
|---|---|
| `npm test` | exit 0; 19 files passed, 3 skipped; 578 tests passed, 25 skipped (the database tests) |
| `npm run test:db` with `SENTINEL_TEST_DATABASE_URL` set (local Docker PostgreSQL 17.12) | exit 0; 3 files, 25 tests passed |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `npm run build` | exit 0 |
| `.kiro/hooks/scripts/validate-release.ps1` | 14 gates passed (last run on `task/T-025-ci`) |
| GitHub Actions `ci` on `main` at 125ae32 | success: checks on Node 22.13.0 and 24.23.0, integration job |

Size: 42 source files (3,401 lines) and 25 test files (3,101 lines) under `src/` and `tests/`; 40 commits since M1 started.

## Correctness properties covered by tests
| Property (design.md) | Where |
|---|---|
| 1 Rules authority | `tests/domain/severity.test.ts`, `tests/injection/injection.test.ts` |
| 2 Escalation determinism | `tests/domain/escalation.test.ts` |
| 3 State machine closure | `tests/orchestrator/fsm.test.ts` (all 192 unlisted pairs, random sequences) |
| 4 Tenant isolation | `tests/domain/rbac.test.ts`, `tests/integration/persistence.test.ts`, `tests/adapters/session-store.test.ts` |
| 5 Idempotent tickets | `tests/shared/idempotency-contract.ts` (in-memory and PostgreSQL), `call-flow.test.ts` |
| 6 Audit chain integrity | `tests/domain/audit-chain.test.ts`, `tests/integration/audit.test.ts` |
| 7 Audit before confirmation | `call-flow.test.ts` (audit order; audit failure stops before any ticket) |
| 8 No personal data in audit or handoff | `tests/contracts/schemas.test.ts`, `audit-chain.test.ts`, `call-flow.test.ts` |
| 9 Redaction before persistence | `tests/domain/redact.test.ts`, `call-flow.test.ts`, type-level check in `persistence.test.ts` |
| 10 Model cannot set trusted fields | `tests/injection/injection.test.ts`, `tests/contracts/schemas.test.ts` |
| 11 Lockout | `fsm.test.ts`, `call-flow.test.ts` |
| 12 Signature enforcement | Not yet: ingress is M2 (T-031) |

## Findings from the diff review
None blocks M1. Each is either tracked in a later task or needs an owner decision.

| ID | Finding | Effect | Where it is handled |
|---|---|---|---|
| F-1 | The orchestrator marks an event as processed before handling it. If handling fails part-way, a retry of the same event is dropped (at-most-once per event). | A transient failure mid-event can lose that event; the caller is re-prompted on the next event | Revisit in T-031 with real retry behavior; option: mark after a successful session write |
| F-2 | The orchestrator uses ports (`ReportStorePort`, `TranscriptStorePort`, `AuditPort`, `IdempotencyPort`) that the PostgreSQL code implements under different method names (for example `reports.save` versus `saveReport`). No test yet runs the orchestrator on the PostgreSQL adapters. | Wiring gap, not a behavior gap | T-031 (service wiring) adds the adapters and an integration test |
| F-3 | Ticket delivery inside the call: up to 3 immediate attempts while holding the idempotency lock; no backoff or durable retry. | A slow ticketing system lengthens the call | T-042. Resolved 2026-12-26: one attempt during the call, then the durable retry worker with backoff and a dead state |
| F-4 | Escalated calls create no ticket. | Requirement 4.4 versus design state machine | OQ-35 (owner decision) |
| F-5 | Lockout locks the entered ID. With ID-only authentication (D-03), a caller who tries different IDs is limited by per-caller rate limits, not by the ID lock. | Brute-force protection depends on T-037 | T-037; weakness documented in D-03 and the threat model |
| F-6 | Keypad entry of incident details is not built; a keypress while collecting re-asks the question. | DTMF fallback covers IDs and yes/no only | T-035 |
| F-7 | Prompts are fixed English text. Model text is never spoken (by design). | Safer, may sound less natural | Owner may revisit after the first live call |
| F-8 | The hook fixture tests run only on Windows PowerShell, so CI does not run them. | Hook regressions are caught only by the local release check | Accept, or port to PowerShell 7 later |
| F-9 | Git reported "Permission denied" on `.git/objects` three times during commits; each commit or merge then completed, and `git fsck` was clean. Likely another git process (IDE) holding files. | Operational, no data loss observed | Watch; pause IDE background git during commits if it recurs |

## Verdict
M1 exit criterion met. Recommend starting M2. M2's live steps (T-030, T-033, T-036) need the owner's Twilio account path (T-003, OQ-28), the Vercel plan and stores (OQ-33, OQ-34), and explicit approval before any live call or spend.
