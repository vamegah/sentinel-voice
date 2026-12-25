# Dependencies

Every dependency is pinned to an exact version and recorded here before it is added (decision record `docs/decisions/0002-toolchain.md`, task T-001). `scripts/check-dependency-pins.ps1` compares `package.json` with this ledger and fails the release check on any mismatch or loose version. Transitive versions are fixed by `package-lock.json`.

Row format (one row per package): `| name | version | license | scan date | purpose |`. The scan date is the date of the vulnerability scan at pin time (YYYY-MM-DD). Licenses are as reported by the npm registry (`npm view <name> license`) on the scan date.

| Package | Version | License | Scan date | Purpose |
|---|---|---|---|---|
| pg | 8.23.1 | MIT | 2026-12-24 | PostgreSQL driver (T-020) |
| zod | 4.6.7 | MIT | 2026-12-24 | Schema validation of config, LLM tool calls and payloads; same major as the TAC SDK dependency |
| @eslint/js | 10.0.1 | MIT | 2026-12-24 | ESLint recommended rules |
| @types/node | 22.20.8 | MIT | 2026-12-24 | Node type definitions matching the minimum supported Node 22 line |
| @types/pg | 8.23.1 | MIT | 2026-12-24 | Type definitions for pg |
| ajv | 8.20.0 | MIT | 2026-12-24 | JSON Schema (draft 2020-12) validation of the contracts in `contracts/schemas/` in tests (T-009) |
| eslint | 10.17.0 | MIT | 2026-12-24 | Linting (`npm run lint`) |
| fast-check | 5.0.1 | MIT | 2026-12-24 | Property-based tests for the design's correctness properties |
| typescript | 6.0.3 | Apache-2.0 | 2026-12-24 | Type checking (`npm run typecheck`); 6.0 line because typescript-eslint 8.77.0 supports TypeScript below 6.1 |
| typescript-eslint | 8.77.0 | MIT | 2026-12-24 | TypeScript rules for ESLint |
| vite | 8.4.5 | MIT | 2026-12-24 | Pinned peer of vitest |
| vitest | 5.1.2 | MIT | 2026-12-24 | Test runner (`npm test`, offline only by default) |

Scan on 2026-12-24: `npm audit` after `npm install --save-exact` reported 0 vulnerabilities across 175 installed packages (174 added).

Planned, not yet added (versions checked on the npm registry 2026-12-24; added and scanned in the task that first needs them):

| Package | Version seen | License | Added in | Note |
|---|---|---|---|---|
| twilio-agent-connect | 2.8.0 | MIT | T-031 (M2) | Requires Node 22.13.0 or later. Depends on fastify, ws, zod 4, twilio 5, pino, axios, dotenv and @segment/analytics-node (usage telemetry, disabled per D-10) |
| twilio | 5.13.1 | MIT | T-031 (M2) | 5.x line because the TAC SDK depends on twilio ^5.10.7; the newer 6.x line is outside that range |

Container images (pinned by tag and index digest in `docker-compose.yml`; not part of the `package.json` ledger check):

| Image | Tag | Digest | License | Read on | Purpose |
|---|---|---|---|---|---|
| postgres (Docker Official Image) | 17.12-trixie | sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 | PostgreSQL License | 2026-12-24 | Local development and integration-test database only (T-020, decision 0003). No vulnerability scan of the image recorded yet |

GitHub Actions used by `.github/workflows/ci.yml` (pinned to full commit SHAs, looked up through the GitHub API on 2026-12-24):

| Action | Tag | Commit SHA | License |
|---|---|---|---|
| actions/checkout | v7.0.1 | 3d3c42e5aac5ba805825da76410c181273ba90b1 | MIT |
| actions/setup-node | v7.2.0 | 8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce | MIT |

Tooling used outside `package.json` (not part of the ledger check): the MCP servers pinned in `.kiro/settings/mcp.json` (`@upstash/context7-mcp` 4.8.0 and `@bytebase/dbhub` 0.6.2; both versions confirmed to exist on the npm registry on 2026-12-23; licenses and vulnerability scans not yet recorded).
