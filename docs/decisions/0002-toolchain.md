# 0002 Toolchain and dependencies

Date: 2026-12-24. Task: T-001. Approver: product owner (approved `tasks.md` on 2026-12-23, which assigns this choice to T-001). Status: ACCEPTED. Exact versions and licenses are in `DEPENDENCIES.md`.

## Context
The requirements fix Node.js and TypeScript (REQ §5). The TAC TypeScript SDK needs Node 22.13.0 or later (INT-01; npm registry `engines` for `twilio-agent-connect` 2.8.0). The design needs schema validation of LLM output, property-based tests for its correctness properties, a PostgreSQL driver, and offline-only default tests. Hosting is Vercel (D-16); Vercel's supported Node versions are not yet verified.

## Decision
| Concern | Choice | Reason |
|---|---|---|
| Runtime | Node.js, `engines` `>=22.13.0`; developed on Node 24.23.0 | TAC minimum; Vercel version support UNVERIFIED until spike T-004a |
| Language | TypeScript 6.0.3, strict mode plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`; ES modules (`"type": "module"`, `NodeNext`) | REQ §5; strictness reduces untrusted-data mistakes. TypeScript 7.x exists but typescript-eslint 8.77.0 supports TypeScript below 6.1 |
| Schema validation | zod 4.6.7 | TAC already depends on zod 4, so one library covers both; validates LLM tool calls before side effects (steering rule 30) |
| Tests | vitest 5.1.2 with vite 8.4.5 pinned; fast-check 5.0.1 for property tests | Fast TypeScript-native runner; live tests excluded unless `SENTINEL_LIVE_TESTS=1` (`vitest.config.ts`) |
| Lint | eslint 10.17.0, @eslint/js 10.0.1, typescript-eslint 8.77.0 strict config, `no-console` as error | `no-console` keeps logging inside the redacting logger (T-011) |
| Database driver | pg 8.23.1 | Plain SQL and migrations keep RLS policies visible; no ORM |
| Telephony SDK | twilio-agent-connect 2.8.0 and twilio 5.13.1, added in T-031 | Not needed before M2; twilio stays on 5.x to match the TAC dependency range |
| HTTP framework | Fastify, through the TAC SDK | TAC's `TACServer` is Fastify-based (INT-05); no second framework |

Deferred to the task that first needs them, each with a ledger row and scan: Redis-compatible client (OQ-34, T-019a), OpenTelemetry SDK and Prometheus client (T-053, T-054), OIDC and SAML libraries (T-051), AWS SDK for S3 and secrets (T-045, T-047), Terraform providers (T-055).

## Alternatives considered
- Jest instead of vitest: slower TypeScript setup.
- TypeScript 7.x: newest line, but not supported by typescript-eslint 8.77.0.
- twilio 6.x: newer, but outside the TAC SDK's dependency range; two copies would split signature-validation code.
- An ORM: hides SQL that RLS and the audit insert-only role depend on.

## Consequences
- `npm run typecheck`, `npm run lint` and `npm test` exist and are wired into `.kiro/policies/release-policy.json`.
- Every new package needs an exact pin and a ledger row before it lands; the hook and `scripts/check-dependency-pins.ps1` enforce this.
- The TAC SDK pulls in `@segment/analytics-node` for usage telemetry; D-10 requires `TAC_ANALYTICS_DISABLED=true`.

## Verification (2026-12-24)
- `npm install --save-exact`: 174 packages added; `npm audit`: 0 vulnerabilities.
- `npm run typecheck`: exit 0. `npm run lint`: exit 0. `npm test`: exit 0 (no test files yet; `--passWithNoTests`).
- `scripts/check-dependency-pins.ps1`: see the release validation run recorded in `docs/implementation-status.md`.
