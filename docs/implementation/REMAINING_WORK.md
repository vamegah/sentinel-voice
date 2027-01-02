# Remaining work

Date: 2026-12-27. Source: `docs/implementation/EXISTING_IMPLEMENTATION_AUDIT.md`. Only PARTIAL, MISSING and DEFECTIVE items are listed. Nothing here is approved yet.

Priority: **P0** blocks the submission or the judge number; **P1** is shown in the demo or judged directly; **P2** is a listed requirement not needed for the demo.

Owner: **Owner** means only the product owner can do it (account, spend, Console, hosting choice). **Agent** means it can be built and tested offline.

## P0: submission blockers

| ID | Item | Status | Owner | Depends on | Done when |
|---|---|---|---|---|---|
| R-01 | Upgrade the Twilio account (Conversation Relay is not offered on trial), accept the Predictive and Generative AI/ML Features Addendum, buy one number for the demo tenant (T-030). Owner: possibly Monday 2026-12-28. | BLOCKED | Owner | spend approval | Number answers with our TwiML. |
| R-02 | Host that keeps the service, PostgreSQL and the judge number working until 2027-02-16. | PARTIAL 2026-12-31: deployed once and destroyed (deploy runs 53073691016, 53075543082, 53080547177; destroy run 53081119616); to be deployed again when the Twilio account is upgraded, and the hosting spike run against it. Decision 0026 (EC2 deployed like CrisisLine: CloudFormation, ECR, SSM, gated GitHub Actions; `voice.aerobriefs.com` and `admin.aerobriefs.com`) replaces the Lightsail and Terraform hosting of decisions 0023 and 0024; the containers passed the hosting spike locally with synthetic data (all checks, including the 300 s call cap) and the server script is tested offline; nothing created in AWS yet | Owner, then Agent | none | `sentinelvoice-bootstrap` created by the owner, the `deploy` workflow approved and green, spike passes against `https://voice.aerobriefs.com`, recorded in `docs/implementation-status.md`. |
| R-03 | First live call end to end with a webhook ticket on the synthetic tenant (T-033 spike, T-036). | BLOCKED | Owner and Agent | R-01, R-02 | Call recorded in `docs/implementation-status.md` with the commands and outcome. |
| R-04 | Number protection and spend alarm (T-071): account-level usage trigger plus the existing admission caps, tuned so judges are never blocked. | MISSING | Owner and Agent | R-01 | Trigger configured; values recorded in `docs/operations.md`. |
| R-05 | Judge instructions, synthetic demo IDs delivered only in Devpost (T-070, OQ-26). | PARTIAL 2026-12-29: draft `docs/judge-instructions.md` with placeholders only; needs the live checks and owner decisions listed there | Agent drafts, Owner submits | R-03 | Draft in `docs/`, no credentials in the repo. |
| R-06 | Devpost text description (T-072), architecture diagram (T-073), video under 3 minutes with a live call in the first 10 to 15 s (T-074), submission by 2027-01-24 (T-075). | MISSING | Owner and Agent | R-03 | Submitted. |

## P1: shown in the demo or judged directly

| ID | Item | Status | Owner | Done when |
|---|---|---|---|---|
| R-07 | Silence detection on live calls (A-D1). | DONE offline 2026-12-27 (decision 0015); live behavior UNVERIFIED | Agent | `tests/ingress/no-input.test.ts` and the loopback test pass. |
| R-08 | Offline end-to-end test of the composed service. | DONE 2026-12-27: `tests/integration/service-e2e.test.ts` (SIMULATED call) | Agent | Passes under `npm run test:db`. |
| R-09 | Stale header comment in `src/ingress/tac-ingress.ts` (A-D3); `design.md` "LLM tools" (A-D2). | DONE 2026-12-27 | Agent | Text matches code. |
| R-10 | Live responder handoff on a real call: whisper and bridge (G-2). Only then may "warm transfer" be claimed. | BLOCKED | Owner and Agent | R-03 | Live result recorded. |
| R-11 | Dashboard checked in a real browser with the simulated IdP; findings fixed. | PARTIAL 2026-12-29: Tenant Admin, Compliance Officer and On-Call Responder views, sign-in, role save and settings save checked in Edge; fake IdP CSP fixed; pagination handler and settings audit fixed and tested (unit and database tests); open: views with ticket data and paging in a browser (need a call) (see `docs/implementation-status.md`) | Agent (Owner to view) | Manual check recorded. |
| R-12 | Audited CSV and JSON export (T-056). Shown for the Compliance Officer persona. | DONE offline 2026-12-29 (decision 0017); browser download not yet tried | Agent | Export routes replace the 501; audit row per export; tests. |
| R-13 | One recorded live run of the OpenRouter adapter (opt-in test, spend approved). | PARTIAL | Agent | Run result recorded. |
| R-14 | Latency measurement and SLO report (T-060) for the 1.2 s p95 target. | MISSING | Agent | Report from real calls, labeled with sample size. |

## P2: listed requirements, not demo-critical

| ID | Item | Status |
|---|---|---|
| R-15 | OpenTelemetry spans per call stage (T-053). | DONE offline 2026-12-29 (decision 0018); export to a real collector not tried |
| R-16 | Prometheus metrics and alert rules (T-054). | DONE offline 2026-12-29 (decision 0019); promtool passes; not scraped by a real Prometheus |
| R-17 | Terraform for Twilio and AWS resources, `terraform validate` in CI (T-055, incl. `infra/s3.tf`). | DONE offline 2026-12-29 (decision 0020); `terraform validate` passes locally and in the CI job; never planned or applied against a real AWS or Twilio account (apply is PLANNED) |
| R-18 | Security review against the threat model (T-061) and failure-injection pass (T-062). | DONE offline 2026-12-29, findings open: T-061 done (`docs/threat-model.md` sections 5 and 8: 32 threats, findings F-01 to F-20, 1 high, 8 medium, 11 low; none fixed yet); T-062 done offline 2026-12-29 (`docs/failure-injection.md`): F-01 to F-03 fixed; F-07 fixed; F-21 fixed 2026-12-29 (stale `pending` tickets claimed by the retry worker); F-04 narrowed 2026-12-29 (per-tenant hourly caps on answered calls and on IDs not found); F-05 fixed 2026-12-29 (rejection audit records limited per caller, reason and hour, and per tenant); F-08 narrowed 2026-12-29 (per-address failure limit and unknown Account SID cache); F-09 narrowed 2026-12-29 (unsigned spend callbacks confirmed with Twilio's REST API, decision 0025); F-13 fixed 2027-01-01 (wording: responders read the tickets of escalated reports, decision 0011 E); F-06 narrowed 2027-01-01 (verification also checks the sealed-segment ledger; removal of sealed records is reported, the unsealed tail is counted); F-10 to F-12 and F-14 to F-20 listed, not fixed |
| R-19 | mTLS to downstream ticketing (INT-21 UNVERIFIED). | MISSING |
| R-20 | Shared call-state store, needed only if the host runs more than one instance (A-D4). | DONE offline 2026-12-27 (decision 0016 B): `PostgresSessionStore`, migration 0009, `tests/integration/session-store-postgres.test.ts`; not used on the AWS host, which runs one instance (decision 0023) |
| R-21 | Recognizer confidence for the low-confidence path; today only a text heuristic (INT-29). | CLOSED 2026-12-29 as a provider limitation (owner decision): Conversation Relay prompt messages carry no confidence value (INT-29 re-checked 2026-12-29). The low-confidence path stays a text rule, not recognizer confidence; reopen only if Twilio documents a confidence field |
| R-22 | ServiceNow, JSM, S3 Object Lock, Secrets Manager, Anthropic, Gemini, real IdPs: live verification. Stay labeled MOCKED until then. | MOCKED |
| R-23 | OQ-37 idempotency key retention. | DONE 2026-12-29 (decision 0022, migration 0010); PostgreSQL test in `tests/integration/retention.test.ts` |

## Recommended implementation sequence

Owner decision 2026-12-29: all live tests are deferred to the end, until the organizers' $25 credit arrives. Until then only offline work is done: R-01, R-03, R-04, R-10, R-13, R-14, the live part of R-11 and live verification under R-22 wait. Offline work goes first: R-12, R-05 (draft), R-15 to R-18, R-21.

1. **Set 1 (Agent, offline, no spend):** R-09, R-07, R-08. Small, unblocks confident live testing. In parallel the owner works on R-01 and R-02.
2. **Set 2 (after R-01, R-02):** host deployment, R-03, R-04, R-10, R-13. Freeze the demo path once a live call works.
3. **Set 3:** R-11, R-12, R-14.
4. **Set 4 (submission):** R-05, R-06. Target recording by 2027-01-20 to leave buffer before 2027-01-25.
5. **Set 5, only if time remains:** R-15 to R-21, each labeled PLANNED in the README until done.
