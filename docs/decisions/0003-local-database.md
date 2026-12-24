# 0003 Local PostgreSQL for development and integration tests

Date: 2026-12-24. Task: T-020. Approver: product owner (chose option 1 on 2026-12-24). Status: ACCEPTED.

## Context
T-020 must prove tenant isolation against a real PostgreSQL with row-level security. The development machine has Docker but no PostgreSQL. The hosted database for Vercel is not chosen yet (OQ-34).

## Decision
- Run PostgreSQL 17.12 in Docker from `docker-compose.yml`, pinned by tag and digest, bound to `127.0.0.1:55432`, with trust authentication because the port is local-only. Synthetic data only.
- `npm run db:up` starts it; `npm run db:down` stops it.
- Integration tests in `tests/integration/` run only when `SENTINEL_TEST_DATABASE_URL` is set (`npm run test:db`). Default `npm test` and the release check stay offline and skip them.
- Each integration run recreates the `sentinelvoice_test` database and applies `db/migrations/`.

## Alternatives considered
- Installing PostgreSQL on the machine: works, but differs per developer.
- Using the future hosted database: needs credentials and network access in tests (steering rule 40).

## Consequences
- The service role `sentinel_app` is created by migration `0001_init`. On a hosted database the migration role may need permission to create roles, or the role is created by the provider console first. To be checked when OQ-34 is decided.
- The trust-authentication setup must never be used outside this local container.
