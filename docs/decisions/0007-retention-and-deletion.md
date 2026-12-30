# 0007 Retention jobs and personal-data deletion (T-044)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to D below as recommended).
## Context
D-05 sets per-tenant defaults (reports and tickets 7 years, redacted transcripts 90 days, no audio) and a deletion path that breaks the link to a person without breaking the audit chain. Until T-044 nothing deleted expired data, and the service role (`sentinel_app`) had no DELETE right on reports, tickets, ticket attempts, responder notices or calls.
## Decision
- **C. Delete path:** the service role gets no new DELETE grants. It deletes only through two `SECURITY DEFINER` functions in `db/migrations/0004_retention.sql`, executable by `sentinel_app` only. Both refuse any tenant other than the transaction's `app.tenant_id`, filter every statement by that tenant, and never touch `audit_log`.
- **A. Report expiry:** `purge_expired` deletes reports older than the tenant's `retention.reports_days` (default 2555) together with their tickets, ticket attempts, responder notices, transcript segments and call row, plus calls past that age with no report. It also deletes transcript segments past their `expires_at`. The periods come from the tenant's stored config and the time from the database clock, so the caller cannot make data expire early.
- **B. Personal-data deletion:** `delete_personal_data` removes the token's `personal_data_map` rows, its `employees` row (hashed employee ID) and the redacted transcript segments of calls that person made (found by audit actor and by the stored ticket's `reporter_token`). Reports, tickets and the audit log keep the token.
- **D. Stored ticket payloads** are deleted with their report. `idempotency_keys` have no retention rule in the requirements and are left as they are (OQ-37). Superseded 2026-12-29 by decision 0022.
- The service runs a purge pass every hour over all tenants (`list_tenants`, decision 0006). Each tenant's run is audited as `retention_run` with counts; each deletion as `personal_data_deleted` with the person's token, the counts and the admin's token as actor. The deletion requires `retention.manage` (Tenant Admin). Operators have `npm run retention:run` and `npm run privacy:delete`; the dashboard function comes in M4.
## Alternatives considered
- DELETE grants for `sentinel_app` on the affected tables: wider access, and any bug or injected query could remove unexpired records.
- Clearing a report's contents and keeping the row: keeps data past its retention period with no stated need.
- Keeping transcripts until they expire after a deletion request: redaction can miss a name, so the transcript may still identify the person.
## Consequences
- The hash chain keeps verifying after deletions, since it holds tokens and hashes only. Audit records of deleted reports remain and refer to IDs that no longer resolve.
- Retention defaults are written twice (`src/tenancy/config.ts` and the migration); a change to one needs the other.
- No claim is made that this meets GDPR, CCPA or any other law (rule 00).
