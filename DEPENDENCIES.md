# Dependencies

Every dependency is pinned to an exact version and recorded here before it is added (decision record `docs/decisions/0002-toolchain.md`, task T-001). `scripts/check-dependency-pins.ps1` compares `package.json` with this ledger and fails the release check on any mismatch or loose version.

Row format (one row per package): `| name | version | license | scan date | purpose |`. The scan date is the date of the vulnerability scan at pin time (YYYY-MM-DD).

| Package | Version | License | Scan date | Purpose |
|---|---|---|---|---|

No dependencies have been added yet.

Tooling used outside `package.json` (not part of the ledger check): the MCP servers pinned in `.kiro/settings/mcp.json` (`@upstash/context7-mcp` 4.8.0 and `@bytebase/dbhub` 0.6.2; both versions confirmed to exist on the npm registry on 2026-12-23; licenses and vulnerability scans not yet recorded).
