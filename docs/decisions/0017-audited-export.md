# 0017 Audited CSV and JSON export (T-056, R-12)
Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 ("use your defaults" for the three open points: leave transcripts and free text out of ticket exports with a fixed column list, keep the contract's 10,000-row cap, only the Compliance Officer exports).
## Context
Requirements 3 and 4.5 give the Compliance Officer view and export of tickets and audit records, and the Tenant Admin persona expects export controls. `POST /exports` was in `contracts/openapi/admin.json` since T-049a but answered 501 (decision 0012 A). An export is data egress, so it needs a tenant boundary, a role check, a size bound and an audit record.
## Decision
- **A. Who:** the route needs both `ticket.export` and `audit.export` (only the Compliance Officer holds them, `src/domain/rbac.ts`), and the requested kind's own action again, as an unrestricted grant. The tenant comes from the session only; a body with any field other than `kind`, `format`, `from` and `to` is refused with 400.
- **B. What:** a fixed column list per kind (`src/admin/export.ts`). Tickets: report_id, reference, status, severity_level, matrix_version, review_flag, escalated, reporter_token, immediate_risk, people_count, injured_count, injury_type, created_at. Each value is checked for its shape before it is written. Free-text report fields (location, hazard type, corrective action, summary, regulatory category) and transcripts are never exported, because they hold callers' own words, which can include names or other personal data, and a file outside the system is no longer under the tenant's retention and deletion controls. Audit records: seq, created_at, event_type, actor, call_id, event_key, payload as canonical JSON, prev_hash, hash; the audit schema already forbids free text in payloads.
- **C. Size:** at most 10,000 rows. The read asks for 10,001; more than 10,000 answers 422 (`SV-EXPORT-001`) with no file and no audit record.
- **D. Audit:** one `export` record per file, actor the signed-in user, payload kind, format, row count and the range if given. It is written before the file is sent; if it fails, the caller gets a 500 and no file.
- **E. Formats:** CSV per RFC 4180 with CRLF and a header row; a cell that starts with `=`, `+`, `-`, `@`, tab or carriage return gets a leading apostrophe so a spreadsheet does not run it as a formula. JSON is an array of objects. Sent as an attachment named `sentinelvoice-<kind>-<UTC time>.<format>`.
- **F. Dashboard:** the tickets page shows an export form only to roles that may export; the On-Call Responder no longer sees the old disabled export line. The browser saves the file through a temporary object URL.
## Consequences
- An export larger than 10,000 rows needs several narrower time ranges.
- A compliance review that needs the free-text fields reads them in the ticket detail page, which is not audited (decision 0011 F: reads are not audited).
- Each export holds the whole file in memory (at most 10,000 rows), which is fine for one process.
## Alternatives considered
- Export the whole incident including free text: rejected by the owner's default; it would move callers' words into files outside retention and personal-data deletion.
- Stream rows without a cap: no clear bound on memory or on what leaves the system in one request.
- Audit after sending: a failed audit write would leave an unrecorded export.
## Not verified
- The browser download path has not been run in a real browser yet; the route, encoders and form are tested offline.
