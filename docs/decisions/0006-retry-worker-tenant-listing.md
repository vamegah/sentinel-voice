# 0006 Tenant listing for the ticket retry worker (T-042)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("the retry worker should use the list_tenants() SECURITY DEFINER function from T-042 to list all tenants").
## Context
The ticket retry worker (`src/orchestrator/ticket-retry.ts`) runs in the service with no call in progress, so it has no tenant context from a verified Twilio request. Row-level security keeps the `sentinel_app` role from reading the `tenants` table across tenants, yet the worker must find due tickets for every tenant, including after a restart.
## Decision
The worker lists tenants with `list_tenants()` (`db/migrations/0003_ticket_retry.sql`), a `SECURITY DEFINER` function with `search_path = public`. It returns `tenant_id`, `tenant_ref`, `region` and `config` for every tenant. `EXECUTE` is revoked from `PUBLIC` and granted to `sentinel_app` only. The worker then claims and sends each tenant's due tickets under that tenant's own context, so ticket reads and writes stay behind row-level security.
## Alternatives considered
- Retry only tenants this process has already resolved from a call: rejected, because retries stall after a restart until that tenant receives another call.
## Consequences
- `sentinel_app` can read every tenant's ID, reference, region and config through this one function. The config holds secret references, not secret values.
- Any new caller of `list_tenants()` needs its own decision; request-handling code must keep taking the tenant from the verified request.
