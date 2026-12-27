# 0011 Admin API contract (T-049a)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to G as recommended).
## Context
M4 builds the compliance and admin dashboard (D-12). The contract-first policy (`.kiro/policies/contracts.json`) blocks code under `src/admin/` until `contracts/openapi/admin` exists. The RBAC policy (`src/domain/rbac.ts`, design Data Models) already defines four roles and their actions. The contract fixes the dashboard's security model, so its choices were put to the owner.
## Decision
- **A. Tenant from the session only.** No tenant ID in any path, query, header or body. Roles are checked on the server for every request, deny by default. A resource of another tenant or one the caller may not see answers 404.
- **B. Session cookie.** An opaque server-side session ID in `sv_session` (`HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/admin`), set by the SSO sign-in (T-051). Every change also needs `X-CSRF-Token` equal to the token stored with the session.
- **C. Editable config:** consent text, on-call numbers, retention periods, relay tuning (except DTMF detection, which stays on), the caller blocklist and the cross-region opt-in. The Twilio account, credentials, LLM and ticketing settings stay operator-only. Secret references are never returned. Changes need the `If-Match` ETag and are audited as `config_change` with field names only.
- **D. Users** are created on first SSO sign-in with no roles; a Tenant Admin assigns roles; a change that would leave no Tenant Admin is refused (409). The first admin of a tenant is set by an operator command (T-051).
- **E. Responders** see the tickets of escalated reports only (reports with a responder notice), and the notices list.
- **F. Auditing:** exports, config changes, role changes and personal-data deletions are audited; ordinary reads are not.
- **G. Shape:** a separate HTTP server in the same process under `/admin/api/v1`; cursor paging with at most 100 items; errors as RFC 9457 `application/problem+json` with the SentinelVoice error code; `x-action` and `x-roles` on every operation, checked against `rbac.ts` by `tests/contracts/admin-contract.test.ts`.
## Alternatives considered
- Bearer tokens kept by the browser: readable by any script on the page.
- Roles from IdP claims: depends on each tenant's IdP setup, which cannot be verified here (INT-25).
- Auditing every read: multiplies the audit chain for little review value.
- Tenant IDs in paths: one more value to cross-check, and a route a client could tamper with.
## Consequences
- Sign-in routes (OIDC and SAML) are added to the contract with T-051.
- `rbac.ts` "assigned" grants for responders are read as "reports with a responder notice" (E) when the admin API is built (T-050).
- New tables for users, roles and sessions come with T-050 and T-051.
