# 0012 Admin API build choices (T-050)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to E as recommended).
## Context
T-050 builds the admin API to `contracts/openapi/admin.json` (decision 0011). The contract left open how sessions are stored, how a request finds its tenant before one is known, how config changes reach the database without wider grants, and what happens before SSO exists (T-051).
## Decision
- **A. Exports** (`POST /exports`) answer 501 until T-056, after the session, CSRF and role checks. 501 was added to the contract.
- **B. Sessions** last at most 8 hours and end after 30 minutes without a request. The database holds the SHA-256 of the session ID, never the ID. Logging out deletes the session row and clears the cookie.
- **C. No development sign-in.** Until T-051, sessions are created only by `PostgresAdminStore.createSession`, used by the tests and later by SSO. No route creates a session, so nothing bypasses SSO; the dashboard cannot be opened locally until T-051.
- **D. Config cache.** A config change replaces this process's cached tenant config; other instances see it on their next tenant resolution.
- **E. Schema and dependency.** Migration `0007_admin.sql` adds `admin_users`, `admin_user_roles` and `admin_sessions` (row-level security on all three) and two `SECURITY DEFINER` functions with `search_path = public, pg_temp`:
  - `resolve_admin_session(hash)`: the one session with that hash, its tenant and roles, before any tenant is known (like `resolve_tenant_by_account_sid`).
  - `update_tenant_config(tenant, expected_hash, changes)`: the transaction's tenant only, the six editable keys only, `retention` and `relay` merged so `audio_days` and `dtmf_detection` keep their values, applied only if the ETag still matches. The service role keeps `SELECT` only on `tenants`.
  Fastify 5.12.10 (the version the TAC SDK already installs) is a pinned direct dependency for the admin server, on `SENTINEL_ADMIN_PORT` (default 8001) on the same host as the voice server.
## Alternatives considered
- Folding T-056 into T-050: a larger change with its own audit and size rules.
- A development login route: a way around SSO that could reach a deployment.
- `UPDATE` on `tenants` for the service role: any code path could then rewrite credentials or the Twilio account.
## Consequences
- `admin_sessions` and `admin_user_roles` have row-level security enabled but not forced, so the owner-run `resolve_admin_session` can read them; the service role is bound as on every table.
- The CSRF token is stored as is; it is compared in constant time and only works together with the session cookie.
- Multi-instance config freshness depends on tenant re-resolution (D).
