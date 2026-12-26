# 0008 Sealed audit export to S3 with Object Lock (T-045)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to F as recommended; no live AWS check).
## Context
D-06 calls the database audit log tamper-evident and allows "immutable" only for segments in S3 with Object Lock once the bucket configuration is applied and checked. The design exports sealed segments of fixed record counts. Contract details are in INT-36.
## Decision
- **A. No live check now.** The code is built and tested with fakes and a mocked S3 sender. No bucket exists, no AWS call is made, and every segment stays labeled not lock-verified until a real bucket passes the checks.
- **B. Lock:** GOVERNANCE with 1 day by default (`SENTINEL_AUDIT_SEAL_LOCK_MODE`, `SENTINEL_AUDIT_SEAL_LOCK_DAYS`). COMPLIANCE is a setting only and is not used for demo or dev.
- **C. Segments:** 100 records by default (`SENTINEL_AUDIT_SEAL_SEGMENT_SIZE`, 10 to 10000). `npm run audit:seal -- --tenant <tok_...> --partial` seals one tenant's remaining records as a shorter segment, for operators and demos.
- **D. One bucket per tenant region** (`SENTINEL_AUDIT_SEAL_US`, `_EU`, `_APAC` as `<AWS region>:<bucket>`). A tenant's segments go only to its own region's bucket; a region without a bucket is not sealed. Only US is expected to be configured; EU and APAC remain not live-verified (D-07).
- **E. Schedule:** the service seals every 10 minutes when any bucket is configured, and not at all otherwise. Operators also have `npm run audit:seal`.
- **F. Schema and dependency:** migration `0005_audit_segments.sql` adds `audit_segments` (insert and update for the service role, no delete, row-level security). `@aws-sdk/client-s3` 3.1197.0 is pinned and in `DEPENDENCIES.md`. The adapter is `src/persistence/seal-s3.ts`, inside the M3 path `src/persistence/seal`.
- Each segment is checked against the chain before upload (consecutive sequence numbers, every hash recomputed, linked to the previous segment's last hash or the genesis hash) and written as canonical JSON lines with `If-None-Match`, a SHA-256 checksum and the lock headers. An identical object left by a crashed run is accepted; a different one under the same key stops the seal.
- A segment row becomes `lock_verified` only when bucket versioning and Object Lock are enabled and the object's checksum, lock mode (COMPLIANCE also satisfies GOVERNANCE) and retain-until date (no earlier than recorded and in the future) are read back and match. Only those segments may be called immutable. Seals and lock checks are audited as `export` events.
- Credentials come from the standard AWS chain; no AWS keys go in the repository or configuration. `SENTINEL_AUDIT_SEAL_ACCOUNT_ID` sets the expected bucket owner.
## Alternatives considered
- Calling uploaded segments immutable without reading the lock back: the bucket could lack versioning or Object Lock, and D-06 forbids the claim.
- COMPLIANCE mode in demo and dev: objects could not be deleted by anyone until retention ends.
- A provider adapter under `src/adapters/storage/`: not an open path in M3; the design places the S3 sealed export in `persistence`.
## Consequences
- `infra/s3.tf` from the task list is not written: `infra/` opens in M4 (`.kiro/policies/phase-scope.json`). The owner moved it to T-055 (Terraform) on 2026-12-26. The bucket settings it needs are recorded in INT-36 and `docs/operations.md`.
- A crash between upload and recording can leave an object for a shorter partial segment that is never recorded; it holds tokens and hashes only and expires with its lock.
- Locked objects cannot be erased on request before their retain-until date, so segments hold tokens and hashes only (D-05).
