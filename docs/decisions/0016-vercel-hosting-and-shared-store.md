# 0016 Vercel hosting shape and shared session store (R-02, R-20)
Date: 2026-12-27. Status: ACCEPTED; hosting parts (A, C, D, E, F) SUPERSEDED 2026-12-29 by decision 0023 (AWS Lightsail). B (PostgreSQL session store) stays built and tested but is not used on that host. Approver: product owner, 2026-12-27 ("approve A to F"; plan: Hobby).
Proposal and sources: `docs/implementation/HOSTING_PROPOSAL.md`; evidence INT-27, INT-42, INT-43.
## Context
D-16 puts the service on Vercel (Fluid compute) on condition of spike T-004a. Vercel ends a function, and its WebSocket, at the plan's maximum duration (Hobby: 300 s), may route a reconnect or webhook to another instance, builds one function per entry, and on Hobby runs cron jobs at most once a day. The service ran as one process with in-memory call state, two Fastify servers and three timer loops.
## Decision
- **A. Spike first.** A Vercel preview of the voice role is driven from the developer machine with self-signed synthetic requests (no Twilio). Pass: signed `POST /twiml` and `/ws` upgrade through Vercel's proxy; the real close time of a held socket on Hobby; the signed callback on a fresh instance. If the first fails, D-16's fallback (always-on host for voice) comes back to the owner.
- **B. Shared store in PostgreSQL.** `PostgresSessionStore` (`src/adapters/session/postgres.ts`) behind `SessionStorePort`, migration 0009: five tables with forced RLS, `expires_at` on every row, SELECT, INSERT and UPDATE for the service role only (no DELETE, decision 0007). Removing an entry sets `expires_at`; `purge_session_state` (SECURITY DEFINER, tenant-checked, database clock) deletes expired rows. Concurrency slots are taken under `pg_advisory_xact_lock`. Chosen by `SENTINEL_SESSION_STORE=postgres`; the default stays `memory` for one local process.
- **C. Database: Neon via the Vercel Marketplace,** in the AWS region nearest the function region. The service uses the pooled URL as `sentinel_app`; migrations and seeding use the direct URL as the owner role.
- **D. Jobs.** `SENTINEL_JOBS=cron` replaces the timer loops with `GET /jobs/run` on the voice server, which needs `Authorization: Bearer <CRON_SECRET>` (compared in constant time; 401 otherwise) and runs one pass of ticket retry, retention, sealing (when configured) and session purge. `vercel.json` schedules it once a day (the Hobby limit). On Hobby each ended call also starts one ticket retry pass without waiting for it (`onCallEnded`); ticket leases make an interrupted or overlapping pass safe. The in-call attempt is unchanged.
- **E. Two Vercel projects from this repository,** voice and admin, chosen by `SENTINEL_SERVICE_ROLE`. The root `server.mjs` loads the compiled `dist/src/server/main.js`; `vercel.json` builds with `npm run build`, sets `maxDuration` 300 and includes `dist`, `fixtures` and the dashboard static files. `.vercelignore` keeps `.env*` and key files out of uploads.
- **F. Call cap 280 s on Hobby** (`SENTINEL_MAX_CALL_SECONDS=280`), so the time-limit notice plays before the platform closes the socket at 300 s. Changes the D-14 demo value from 300 s on the Vercel deployment only.
## Consequences
- Local runs keep working unchanged (memory store, loops, both servers in one process).
- Each caller turn now makes a few extra database round trips when the PostgreSQL store is on; T-060 measures it.
- The call session JSON in `session_calls` can hold up to three digits of a keypad entry while it is being typed, the incident slot values, tokens and hashes, for at most the session TTL (1 hour) plus the next daily purge. It is under RLS and never logged. The 4-digit ID itself is never stored.
- Instance-local timers (call cap, keypad pause, no-input) stay with the instance holding the socket, which lives as long as the socket.
- Vercel detecting `server.mjs` when `listen()` is called inside the TAC SDK, and `functions` settings applying to it, are UNVERIFIED until the spike.
- Open: a public ticket receiver for the hosted demo (today `tickets:local` on the owner's machine).
## Alternatives considered
- Upstash Redis for sessions: a second vendor and SDK, tenant isolation by key naming only.
- One Vercel project serving voice and admin: puts the dashboard on the voice origin.
- Pro plan: per-minute cron and 800 s functions; not chosen (owner is on Hobby).
