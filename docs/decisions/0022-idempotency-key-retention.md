# 0022 Idempotency key retention (OQ-37, R-23)
Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 (option (i)).
## Context
`idempotency_keys` rows hold result records (for example a ticket reference) and had no retention rule; decision 0007 D left them in place. The table has no report column: only `ticket_create` keys can be matched to a report, through `tickets.idempotency_key`. Keys of the other scopes (`inbound_event`, `audit_append`, `export`, `usage_trigger`) are hashes with no report behind them. An earlier description of the options gave the report period as 90 days; D-05 sets reports at `retention.reports_days`, default 2555 days, and transcripts at 90.
## Decision
- **A.** `ticket_create` keys are deleted with their ticket: once `purge_expired` has removed a ticket (with its report), its key is deleted.
- **B.** Keys of every other scope expire after the tenant's report retention period (`retention.reports_days`, default 2555 days), counted from the key's `created_at`.
- **C.** Deletion runs only through a new `SECURITY DEFINER` function `purge_idempotency_keys` (`db/migrations/0010_idempotency_retention.sql`), with the same rules as `purge_expired` (decision 0007 C): only the transaction's tenant, every statement filtered by it, the period from the stored config, the database clock, `search_path` pinned, `EXECUTE` for `sentinel_app` only. The service role still has no DELETE right on the table.
- **D.** The hourly retention pass calls it right after `purge_expired` in the same transaction, and the `retention_run` audit record gains `idempotency_keys_deleted`.
## Consequences
- A redelivery of an event older than the report period is no longer recognized as a duplicate. Twilio retries arrive within minutes, so this has no practical effect.
- Once a ticket's key is gone, the ticket itself is gone too, so no second ticket can be created for that report by the call path.
- The 2555-day default is now written in three places (`src/tenancy/config.ts`, migrations 0004 and 0010).
## Alternatives considered
- (ii) A shorter fixed period for call-event keys: not chosen by the owner.
- (iii) Keep keys without expiry: rows hold result records with no stated need past the report period.
- Changing `purge_expired` to return the count: needs a drop and recreate of a function other code depends on; a separate function keeps 0004 unchanged.
