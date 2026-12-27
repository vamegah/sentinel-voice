# Hosting on Vercel and the shared store (R-02, R-20): proposal

Date: 2026-12-27. Status: PROPOSED, not approved. Builds on decision D-16 (owner chose Vercel; spike T-004a is its condition) and A-D4 in `EXISTING_IMPLEMENTATION_AUDIT.md`. Evidence: INT-27 (updated), INT-42, INT-43.

## Facts that shape the choice

| Fact | Source (read 2026-12-27) | Effect on SentinelVoice |
|---|---|---|
| WebSockets run on Fluid compute on all plans. A connection stays on one instance and closes when the function reaches its maximum duration. | https://vercel.com/docs/functions/websockets | The Conversation Relay socket lives for one function invocation. |
| Maximum duration: Hobby 300 s (default and maximum); Pro 300 s default, 800 s maximum. | https://vercel.com/docs/functions/limitations | On Hobby the platform cuts the socket at 300 s, the same as our call cap (D-14). |
| Reconnects can reach another instance; state must be in an external store. After a deploy, open connections can stay on the old deployment. | websockets page | Call sessions, rate counters, concurrency slots and ID locks must leave instance memory (R-20). |
| Fastify: Vercel builds one function from an entry in the root or `src/` (`index`, `app`, `server`) that calls `fastify.listen()`. | https://vercel.com/docs/frameworks/backend/fastify | Our service runs two Fastify apps (voice on the TAC SDK server, admin) and three `setInterval` loops in one process. That shape does not map to one function as is. |
| Cron Jobs: Hobby only once per day, within the hour; Pro once per minute. | https://vercel.com/docs/cron-jobs/usage-and-pricing | The ticket retry loop (minutes) cannot run as a Hobby cron. Retention and sealing can run daily. |
| Hobby: free, fixed monthly usage (for example 360 GB-hrs provisioned memory, 4 CPU-hrs). Exceeding a limit can pause the feature for up to 30 days. | https://vercel.com/docs/plans/hobby | A pause during judging would break the judge number. Admission caps (T-037) bound usage; a Hobby pause is still a risk. Whether Hobby terms allow a contest entry is UNVERIFIED. |
| Neon (Vercel Marketplace Postgres) pools with PgBouncer in transaction mode. `SET` and session advisory locks are not supported on pooled connections; `set_config(..., true)` inside a transaction is the documented RLS pattern. Use a direct connection for migrations. | https://neon.com/docs/connect/connection-pooling | Our code uses only `set_config('app.tenant_id', $1, true)` and transaction-scoped advisory locks (checked with `git grep`), so it fits the pooled connection. |

## Open owner question

**Which Vercel plan is the account on, Hobby or Pro?** Options C and D depend on it. Pro pricing was not read.

## Proposed decisions (A to F)

- **A. Spike first (T-004a, D-16 conditions).** Deploy the voice entry with the in-memory store to a Vercel preview and drive it from this machine with self-signed synthetic requests, as the loopback tests do. No Twilio account and no real call needed. Pass when: (1) `POST /twiml` and the `/ws` upgrade work with signature checks through Vercel's proxy, (2) a socket held open shows the real close time on the owner's plan, (3) the `<Connect action>` callback works on a fresh instance. If (1) fails, D-16's fallback applies: an always-on host for the voice routes, which is a new owner decision. Owner action: `vercel login` and link the project (the agent cannot sign in).
- **B. Shared store in PostgreSQL, not Redis.** A `PostgresSessionStore` behind the existing `SessionStorePort`. Migration 0009 would add tables for call sessions (version column for compare-and-set), processed event IDs, counters, slots and flags, each with `tenant_id` under the same forced row-level security as every tenant table and an `expires_at`, with expired rows removed by the retention pass. The existing session-store contract tests run against it. Reasons: one data vendor, tenant isolation enforced by the database instead of key prefixes, no new dependency, and the PostgreSQL test harness already exists. Cost: a few extra database round trips per caller turn; measured in T-060 against the 1.2 s target. Rejected: Upstash Redis (second vendor and SDK; tenant isolation by key naming only).
- **C. Database: Neon from the Vercel Marketplace,** in the AWS region closest to the function region (Vercel default `iad1`). The app uses the pooled URL as `sentinel_app`; migrations and `seed:demo` use the direct URL as the owner role. Neon role and RLS behavior beyond the pooling page is UNVERIFIED until the spike. Owner action: install the integration (free tier pricing not read).
- **D. Background jobs.** Replace the three `setInterval` loops on Vercel with signed routes (`Authorization: Bearer <CRON_SECRET>`, 401 otherwise) that run one pass each. Retention and sealing run as daily crons on either plan. Ticket retries: on Pro, a cron every minute; on Hobby, a daily cron plus one bounded retry pass after each call ends. Local runs keep the loops.
- **E. Deployment shape: two Vercel projects from this repository.** A voice project and an admin project, one entry selected by an environment variable, so the dashboard stays on its own origin as it does on its own port today. Each gets its own domain and Firewall rate limits.
- **F. Call cap on Hobby.** Set `SENTINEL_MAX_CALL_SECONDS` to 280 so the time-limit notice plays before the platform closes the socket at 300 s. This changes the D-14 demo value from 300 s, so it needs approval. On Pro, keep 300 s and set the function maximum duration above it.

## Order if approved

1. A (spike, about half a day), with owner steps for Vercel and Neon.
2. B (store, migration 0009, tests), offline.
3. D and E (entries, cron routes, `vercel.json`), then a preview deployment.
4. F with the plan answer. Then R-03 (first live call) can use the Vercel URL instead of the tunnel.

## What does not change

Tenant isolation, signature checks, the admin session rules (decisions 0011 to 0013), and the state machine. Local runs (`npm run start:local`) keep the in-memory store and loops.
