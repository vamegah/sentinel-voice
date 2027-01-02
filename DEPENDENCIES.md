# Dependencies

Every dependency is pinned to an exact version and recorded here before it is added (decision record `docs/decisions/0002-toolchain.md`, task T-001). `scripts/check-dependency-pins.ps1` compares `package.json` with this ledger and fails the release check on any mismatch or loose version. Transitive versions are fixed by `package-lock.json`.

Row format (one row per package): `| name | version | license | scan date | purpose |`. The scan date is the date of the vulnerability scan at pin time (YYYY-MM-DD). Licenses are as reported by the npm registry (`npm view <name> license`) on the scan date.

| Package | Version | License | Scan date | Purpose |
|---|---|---|---|---|
| @aws-sdk/client-s3 | 3.1197.0 | Apache-2.0 | 2026-12-26 | S3 client for sealed audit segments with Object Lock (T-045, decision 0008); `npm audit --omit=dev` found 0 vulnerabilities |
| @aws-sdk/client-secrets-manager | 3.1197.0 | Apache-2.0 | 2026-12-26 | AWS Secrets Manager client for vault secret references (T-047, decision 0010); `npm audit --omit=dev` found 0 vulnerabilities |
| fastify | 5.12.10 | MIT | 2026-12-26 | HTTP server for the admin API (T-050, decision 0012); the same version the TAC SDK already installs; `npm audit --omit=dev` found 0 vulnerabilities |
| @node-saml/node-saml | 5.2.0 | MIT | 2026-12-26 | SAML 2.0 sign-in for the dashboard (T-051, decision 0013); 5.2.0 includes the fixes for CVE-2025-54369 and CVE-2025-54419; `npm audit --omit=dev` found 0 vulnerabilities |
| openid-client | 6.9.1 | MIT | 2026-12-26 | OpenID Connect sign-in for the dashboard (T-051, decision 0013); published with provenance; `npm audit --omit=dev` found 0 vulnerabilities |
| jose | 6.3.1 | MIT | 2026-12-26 | Dev only: signs ID tokens for the fake OIDC issuer in tests (T-051); the same version openid-client uses |
| xml-crypto | 6.4.0 | MIT | 2026-12-26 | Dev only: signs synthetic SAML responses in tests (T-051); the same version node-saml uses; 6.0.1 and later fix CVE-2025-29775 |
| @opentelemetry/api | 1.9.1 | Apache-2.0 | 2026-12-29 | OpenTelemetry API for lifecycle spans (T-053, decision 0018); 1.9 line because sdk-trace 2.12.2 needs api below 1.10 (INT-44); the same version vitest resolves; `npm audit --omit=dev` found 0 vulnerabilities |
| @opentelemetry/sdk-trace | 2.12.2 | Apache-2.0 | 2026-12-29 | Tracer provider, span processors and the in-memory exporter for tests (T-053); line 2 (`latest-2`), high-severity and security fixes until 2027-09-30 (INT-44); replaces the deprecated sdk-trace-base; `npm audit --omit=dev` found 0 vulnerabilities |
| @opentelemetry/exporter-trace-otlp-http | 0.223.3 | Apache-2.0 | 2026-12-29 | OTLP/HTTP span export when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set (T-053); line 2, matches sdk-trace 2.12.2 (INT-44); `npm audit --omit=dev` found 0 vulnerabilities |
| @opentelemetry/sdk-metrics | 2.12.2 | Apache-2.0 | 2026-12-29 | Meter provider for the service metrics (T-054, decision 0019); line 2, same version the trace exporter already installed; `npm audit --omit=dev` found 0 vulnerabilities |
| @opentelemetry/exporter-prometheus | 0.223.3 | Apache-2.0 | 2026-12-29 | Prometheus scrape endpoint on 127.0.0.1 when `SENTINEL_METRICS_PORT` is set, and the serializer the tests read metrics through (T-054, INT-45); line 2 (`latest-2`); `npm audit --omit=dev` found 0 vulnerabilities |
| yaml | 2.9.1 | ISC | 2026-12-29 | Dev only: parses `ops/alerts.yml` in `tests/observability/alerts.test.ts` (T-054); no dependencies |
| pg | 8.23.1 | MIT | 2026-12-24 | PostgreSQL driver (T-020) |
| twilio | 5.13.1 | MIT | 2026-12-25 | Twilio SDK: request signature validation (`validateRequest`, `validateRequestWithBody`) for our callback route (T-031). 5.x line because the TAC SDK depends on twilio ^5.10.7; 6.x is outside that range |
| twilio-agent-connect | 2.8.0 | MIT | 2026-12-25 | TAC SDK multi-tenant voice server: TwiML, Conversation Relay WebSocket, per-tenant signature checks (T-031, decision 0004). Requires Node 22.13.0 or later. Brings fastify, ws, zod 4, twilio 5, pino, axios, dotenv and @segment/analytics-node (usage telemetry, disabled per D-10) |
| zod | 4.6.7 | MIT | 2026-12-24 | Schema validation of config, LLM tool calls and payloads; same major as the TAC SDK dependency |
| @eslint/js | 10.0.1 | MIT | 2026-12-24 | ESLint recommended rules |
| @types/node | 22.20.8 | MIT | 2026-12-24 | Node type definitions matching the minimum supported Node 22 line |
| @types/pg | 8.23.1 | MIT | 2026-12-24 | Type definitions for pg |
| ajv | 8.20.0 | MIT | 2026-12-24 | JSON Schema (draft 2020-12) validation of the contracts in `contracts/schemas/` in tests (T-009) |
| eslint | 10.17.0 | MIT | 2026-12-24 | Linting (`npm run lint`) |
| fast-check | 5.0.1 | MIT | 2026-12-24 | Property-based tests for the design's correctness properties |
| @types/ws | 8.18.2 | MIT | 2026-12-25 | Type definitions for ws |
| typescript | 6.0.3 | Apache-2.0 | 2026-12-24 | Type checking (`npm run typecheck`); 6.0 line because typescript-eslint 8.77.0 supports TypeScript below 6.1 |
| typescript-eslint | 8.77.0 | MIT | 2026-12-24 | TypeScript rules for ESLint |
| ws | 8.23.4 | MIT | 2026-12-25 | WebSocket client in tests that play Conversation Relay against the local TAC server (T-031); same version the TAC SDK resolves |
| vite | 8.4.5 | MIT | 2026-12-24 | Pinned peer of vitest |
| vitest | 5.1.2 | MIT | 2026-12-24 | Test runner (`npm test`, offline only by default) |

Scan on 2026-12-24: `npm audit` after `npm install --save-exact` reported 0 vulnerabilities across 175 installed packages (174 added).
Scan on 2026-12-29 (T-054): `npm install --save-exact` of `@opentelemetry/sdk-metrics`, `@opentelemetry/exporter-prometheus` and (dev) `yaml` added 2 packages; `npm audit` and `npm audit --omit=dev` reported 0 vulnerabilities across 332 audited packages.
Scan on 2026-12-29 (T-053): `npm install --save-exact` of the three OpenTelemetry packages added 11 packages; `npm audit` and `npm audit --omit=dev` reported 0 vulnerabilities across 330 audited packages.
Scan on 2026-12-25 (T-031): `npm audit` after adding twilio, twilio-agent-connect, ws and @types/ws reported 0 vulnerabilities across 299 dependencies (143 production, 156 development). npm warned that scmp 2.1.0, a dependency of twilio 5.13.1, is deprecated.

Container images (pinned by tag and index digest in `docker-compose.yml`; not part of the `package.json` ledger check):

| Image | Tag | Digest | License | Read on | Purpose |
|---|---|---|---|---|---|
| postgres (Docker Official Image) | 17.12-trixie | sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 | PostgreSQL License | 2026-12-24 | Local development and integration-test database (T-020, decision 0003), and the production database in `deploy/aws/compose.yml` with password authentication (decision 0023). No vulnerability scan of the image recorded yet |
| hashicorp/terraform | 1.17.3 | sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f | BUSL-1.1 (Business Source License; internal use allowed by the Additional Use Grant, not legal advice) | 2026-12-29 | `terraform fmt`, `init -backend=false` and `validate` on `infra/` locally and in CI (T-055, decision 0020); latest release 1.17.3 (2026-12-02, HashiCorp releases API); index digest from Docker Hub. No vulnerability scan of the image recorded |
| node (Docker Official Image) | 22.24.0-bookworm-slim | sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e | MIT (Node.js); Debian packages under their own licenses | 2026-12-29 | Base of the service image `deploy/aws/Dockerfile` (decision 0023); latest 22.x slim on Docker Hub, pushed 2026-12-19. No vulnerability scan of the image recorded |
| caddy (Docker Official Image) | 2.11.9-alpine | sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 | Apache-2.0 | 2026-12-29 | https and WebSocket reverse proxy in `deploy/aws/compose.yml` (decision 0023); latest 2.11.x alpine on Docker Hub. No vulnerability scan of the image recorded |
| bash (Docker Official Image) | 5 | sha256:86e6fc84d9b6aee1501da6eeaf3b5c89b7c3dc2b57de12fa4c642d02f8b66fd1 | GPL-3.0-or-later | 2026-12-31 | CI only: runs `deploy/aws/test-rollback.sh` with fake `docker` and `aws` (decision 0026); the same digest CrisisLine's CI uses. No vulnerability scan of the image recorded |
| rhysd/actionlint | 1.7.12 | sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667 | MIT | 2026-12-31 | CI only: workflow checks in job `deploy-assets` (decision 0026). No vulnerability scan of the image recorded |
| prom/prometheus | v3.17.0 | sha256:a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c | Apache-2.0 | 2026-12-29 | CI only: `promtool check rules ops/alerts.yml` in `.github/workflows/ci.yml` (T-054, decision 0019); latest stable release (GitHub release v3.17.0, published 2026-12-11); index digest from Docker Hub. Pinned in the workflow, not in `docker-compose.yml`. No vulnerability scan of the image recorded |

Command-line tools run with `npx` at a pinned version (not installed into `package.json`; not part of the ledger check):

| Tool | Version | License | Read on | Purpose |
|---|---|---|---|---|
| cfn-lint (PyPI) | 1.64.0 | MIT-0 | 2026-12-31 | CI only: `pip install cfn-lint==1.64.0` in job `deploy-assets` to check `deploy/aws/bootstrap.yml` and `stack.yml` (decision 0026); the version CrisisLine's CI uses. Installed with its dependencies unpinned; no vulnerability scan recorded |
| vercel (Vercel CLI) | 69.11.1 | Apache-2.0 | 2026-12-29 | `npx vercel@69.11.1` for the T-004a spike: link, set non-secret environment variables, preview deploy (decision 0016, owner approval 2026-12-29); latest on npm 2026-12-29; needs Node 22 or later. No vulnerability scan recorded |

GitHub Actions used by `.github/workflows/ci.yml`, `deploy.yml` and `destroy.yml` (pinned to full commit SHAs, looked up through the GitHub API on 2026-12-24; configure-aws-credentials, used only by the deploy workflows, on 2026-12-29, release of 2026-12-15; amazon-ecr-login, setup-buildx-action and build-push-action on 2026-12-31, the same commits CrisisLine pins, decision 0026):

| Action | Tag | Commit SHA | License |
|---|---|---|---|
| actions/checkout | v7.0.1 | 3d3c42e5aac5ba805825da76410c181273ba90b1 | MIT |
| actions/setup-node | v7.2.0 | 8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce | MIT |
| aws-actions/configure-aws-credentials | v6.3.3 | 789683517d297d8e6dae7a179e3ab5483a61a739 | MIT |
| aws-actions/amazon-ecr-login | v2.2.1 | 4e2d8e39d7a39068ab482ed3757ebcfbe06f5e47 | MIT |
| docker/setup-buildx-action | v4.4.1 | f87e5991a6d7451dcb8d9637bfbc97413f497069 | Apache-2.0 |
| docker/build-push-action | v7.4.0 | c3c9e263c25d99ce0380d002d59b67737d91b0dc | Apache-2.0 |

Terraform providers (pinned exactly in `infra/versions.tf`, checksums for linux_amd64, windows_amd64, darwin_amd64 and darwin_arm64 in `infra/.terraform.lock.hcl`; not part of the `package.json` ledger check):

| Provider | Version | License | Read on | Purpose |
|---|---|---|---|---|
| hashicorp/aws | 6.75.0 | MPL-2.0 | 2026-12-29 | S3 sealed audit bucket, Secrets Manager secrets, IAM policies (T-055); official tier, published 2026-12-03, signed by HashiCorp |
| twilio/twilio | 0.18.46 | MIT | 2026-12-29 | Demo number webhook (import only) and daily spend trigger (T-055); community tier, self-signed (key ID 2D8261056119B780), last release 2024-06-07, README: "PILOT and NOT under active development and maintenance" (INT-23) |

Tooling used outside `package.json` (not part of the ledger check): the MCP servers pinned in `.kiro/settings/mcp.json` (`@upstash/context7-mcp` 4.8.0 and `@bytebase/dbhub` 0.6.2; both versions confirmed to exist on the npm registry on 2026-12-23; licenses and vulnerability scans not yet recorded).

Vendored assets (copied into the repository and served by the dashboard; no package is installed, so not part of the `package.json` ledger check):
| Asset | Version | License | Read on | Purpose |
|---|---|---|---|---|
| Lucide icons (lucide-static) | 1.98.0 | ISC; icons derived from Feather under MIT (both texts in `src/admin/web/static/icons/LICENSE`) | 2026-12-31 | 57 SVG files in `src/admin/web/static/icons`, served by exact name as `image/svg+xml` and drawn as CSS masks, so views never emit SVG and the CSP stays `img-src 'self'` (T-052 enterprise redesign, owner approved 2026-12-31). Taken from the npm tarball after checking its integrity hash; credited in `NOTICE`. A test checks that the files hold no script, event handler, link or external reference |
