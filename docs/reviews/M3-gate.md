# M3 gate review (escalation and integrations)

Date: 2026-12-26. Reviewer: agent; for owner sign-off. Milestone M3 per `docs/plan/full-implementation-plan.md` section 4. The review itself changed no code; the owner then chose to fix G-1, G-3, G-4 and G-6 on this branch (see "Fixes after the review").

## Exit criterion
"Critical call hands off; duplicate webhook retries create one ticket; rate-limit tests green."

| Part | Status | Evidence |
|---|---|---|
| Critical call hands off | **Met offline only.** Not tried on a live call. | `tests/orchestrator/handoff.test.ts`, `tests/ingress/handoff.test.ts` (signed loopback: escalation, `<Dial>` with whisper, failed dial alerts the responder). The live check needs T-033 and T-036, which wait for the Twilio upgrade. "Warm transfer" is not claimed (D-01). |
| Duplicate webhook retries create one ticket | Met | `tests/orchestrator/ticket-retry.test.ts`, `tests/integration/orchestrator-postgres.test.ts` (timeout then one ticket; lost acknowledgement then one ticket; two concurrent workers acknowledge once) |
| Rate-limit tests green | Met | `tests/abuse/admission.test.ts` (T-037, M2); still green |

## Tasks
All ten M3 tasks are done: T-040, T-041, T-042, T-043, T-044, T-045, T-046, T-047, T-048, T-049. `infra/s3.tf` from T-045 was moved to T-055 by the owner. Details and per-task results are in `docs/implementation-status.md`; owner decisions are 0006 to 0010.

| Task | Acceptance | Status |
|---|---|---|
| T-040 | Critical call reaches responder phone with whisper; failure path tested | Failure path tested; the responder phone is reached only in loopback tests (G-2) |
| T-041 | Responder record created before dial | Met |
| T-042 | Same call retried gives one ticket; timeout then retry gives one | Met |
| T-043 | Contract tests pass; labeled MOCKED in docs | Met after the fix for G-3 (README capability table) |
| T-044 | Expired data removed; chain still verifies | Met |
| T-045 | Segment hash matches DB chain; immutability claimed only after bucket check | Met with mocked AWS |
| T-046 | Cross-region call without opt-in rejected | Met |
| T-047 | No secret values in config, logs or errors | Met with mocked AWS |
| T-048 | Stub clearly labeled in docs and responses | Met |
| T-049 | Same contract tests as T-034 | Met after the fix for G-1 |

## Commands and results (2026-12-26, branch `task/M3-gate` at main `2c0893d`)
| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `npm run build` | exit 0 |
| `npm test` | exit 0; 41 files passed, 7 skipped; 883 tests passed, 43 skipped (the database tests) |
| `npm run test:db` with `SENTINEL_TEST_DATABASE_URL` set (local Docker PostgreSQL 17.12) | exit 0; 7 files, 43 tests passed |
| `.kiro/hooks/scripts/validate-release.ps1` | 14 gates passed (last run on `task/T-049-anthropic-gemini`) |
| GitHub Actions `ci` on `main` at `2c0893d` | success |

Size: 88 source files (7,685 lines) and 54 test files (7,130 lines) under `src/` and `tests/`; 24 commits on main since M3 started (after `3799264`).

## Correctness properties: what M3 added
| Property (design.md) | M3 coverage |
|---|---|
| 4 Tenant isolation | `audit_segments` RLS and cross-tenant insert refused (`tests/integration/seal.test.ts`); retention functions refuse another tenant's ID (`tests/integration/retention.test.ts`); secrets prefix rule in the vault adapter (`tests/adapters/vault-secrets.test.ts`); ticketing and LLM routers use the stored config only |
| 5 Idempotent tickets | Durable retry with the same key (T-042); app-side dedupe for ServiceNow and JSM (`tests/adapters/vendor-ticketing.test.ts`, vendor behavior UNVERIFIED) |
| 6 Audit chain integrity | Chain still verifies after retention deletes and personal-data deletion; sealed segments re-check every hash before export (`tests/persistence/seal.test.ts`) |
| 8 No personal data in audit or handoff | Handoff data IDs only (T-040); sealed segments hold the audit records only; `personal_data_deleted` stores the token only |
| 12 Signature enforcement | Handoff whisper and dial-result routes verified like every Twilio request (`tests/ingress/handoff.test.ts`) |

## Findings
| ID | Finding | Effect | Proposed handling |
|---|---|---|---|
| G-1 | The Anthropic and Gemini adapters do not run the shared LlmPort contract suite (`tests/shared/llm-port-contract.ts`), which T-049's acceptance requires ("same contract tests as T-034"). Their own tests cover similar ground but not the interpreter round trip or the per-tenant request check. | T-049 acceptance not met | Small fix: run `llmPortContract` for both adapters with a fake fetch, before M4 |
| G-2 | The handoff has never run on a live call: `<Dial>` after `<Connect>`, `answerOnBridge`, and the whisper request parameters are UNVERIFIED (INT-33). | The exit criterion's first part is met offline only | T-033 and T-036 after the Twilio upgrade; no video claim before then (rule 50) |
| G-3 | `README.md` is out of date: it says the repository has no application code or tests. No document lists capabilities with the PLANNED, MOCKED, SIMULATED or STUB labels that rule 50 requires for the submission. | Misleading for judges and reviewers; the public repository must have run instructions | Rewrite the README status, run instructions and a labeled capability table (documentation only) |
| G-4 | `docs/threat-model.md` does not cover the privileged paths M3 added: `list_tenants`, `purge_expired` and `delete_personal_data` (SECURITY DEFINER), the AWS credential chain for S3 and Secrets Manager, and the operator CLIs (`privacy:delete` records a self-asserted actor). | Threats not reviewed in one place | Add rows for these paths (documentation only) |
| G-5 | Mocked or never called live: ServiceNow and JSM (INT-34, INT-35), S3 Object Lock (INT-36), Secrets Manager (INT-38), OpenAI regional endpoints (INT-37), Anthropic and Gemini (INT-39). IAM policies and buckets are not provisioned (`infra/` is M4, T-055). | None of these may be shown or described as working (rule 50) | Keep labeled; live checks only with owner approval and accounts |
| G-6 | A demo tenant seeded before T-046 has no `cross_region_opt_in`, so the residency guard rejects its calls. | The first live call would be refused | Run `npm run seed:demo` again before T-036; add that step to `docs/operations.md` |
| G-7 | Retention defaults (2555 and 90 days) are written in both `src/tenancy/config.ts` and migration `0004`. | A change to one could silently differ from the other | Accept (decision 0007 notes it), or add a test that compares them |
| G-8 | A crash between upload and recording during a `--partial` seal can leave an object that is never recorded. | Tokens and hashes only; expires with its lock | Accept (decision 0008) |
| G-9 | Open questions still open: OQ-21 (judge number), OQ-34 (hosting stores), OQ-37 (idempotency key retention). | OQ-21 and OQ-34 block deployment; OQ-37 is a gap in the retention rules | Owner decisions before M5 and M6 |
| G-11 | `list_tenants` (0003) and `resolve_tenant_by_account_sid` (0001) are `SECURITY DEFINER` with `search_path = public` only. PostgreSQL searches `pg_temp` first when it is not listed, so a session of the service role could shadow `tenants` with a temporary table and make these functions return rows it made up. The T-044 functions already use `public, pg_temp`. | Low: only the service role itself can do this, but an injected query could then spoof tenant resolution. Confirmed: before the fix, `list_tenants()` returned a fake tenant from a temporary table | Fixed on 2026-12-26 by migration `0006_definer_search_path.sql` (owner chose to fix now) |
| G-10 | "Permission denied" on `.git/objects` recurred once during a T-043 commit; the retry succeeded (same as M1 F-9). | Operational, no data loss observed | Watch |

## Verdict
M3 is done offline. After the fixes below, every M3 acceptance is met offline; the live handoff (G-2) stays open until the Twilio upgrade. G-11 was fixed afterwards. Recommend moving `currentMilestone` to M4.

## Fixes after the review (same branch)
| Finding | Fix | Check |
|---|---|---|
| G-1 | `tests/adapters/anthropic-gemini-contract.test.ts` runs the shared `llmPortContract` for both adapters against a fake fetch with each API's documented response shape, including a real timeout through the adapter's own abort signal | 12 tests pass |
| G-3 | `README.md` rewritten: current status, a capability table labeled Tested offline, MOCKED, STUB or PLANNED, run instructions for the offline and database tests, and a link to the operations steps | Documentation |
| G-4 | `docs/threat-model.md` rows TH-21 (SECURITY DEFINER functions), TH-22 (AWS credentials and secrets), TH-23 (operator deletion actor), TH-24 (sealed segment tampering) | Documentation |
| G-6 | `docs/operations.md` step 4 says to run `npm run seed:demo` again after T-046 | Documentation |

| G-11 | Migration `0006_definer_search_path.sql` sets `search_path = public, pg_temp` on `resolve_tenant_by_account_sid` and `list_tenants`, as the PostgreSQL 17 docs advise for SECURITY DEFINER functions | `tests/integration/definer-functions.test.ts`: both tests fail without the migration (the fake tenant is returned) and pass with it; `npm run test:db` 45 passed |

After the fixes: `npm test` exit 0, 42 files passed, 7 skipped, 895 tests passed, 43 skipped; `npm run lint` exit 0; release check 14 gates passed.
