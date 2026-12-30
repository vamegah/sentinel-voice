# 0020 Terraform for AWS and Twilio, validated in CI (T-055, R-17)
Date: 2026-12-29. Status: ACCEPTED. Approver: product owner, 2026-12-29 (CLI option A: Terraform 1.17.3; Twilio scope option a: number webhook and spend trigger, import only, off by default, validated only; runner option i: pinned Docker image locally and in CI).
## Context
Requirements 6 ask for Terraform for Twilio resources and CI; decision 0008 moved `infra/s3.tf` for the sealed audit bucket here. The official Twilio provider is a pilot that is not maintained (last release 2024-06-07, INT-23). Terraform 1.6 and later is under the Business Source License 1.1; OpenTofu is the MPL-2.0 alternative (INT-46). Creating a Twilio IncomingPhoneNumber buys a number.
## Decision
- **A. CLI and providers:** Terraform 1.17.3, `hashicorp/aws` 6.75.0, `twilio/twilio` 0.18.46, all pinned exactly; provider checksums for four platforms in `infra/.terraform.lock.hcl`.
- **B. Runner:** the `hashicorp/terraform:1.17.3` image pinned by digest, the same command locally (`infra/README.md`) and in the CI job `terraform` (`fmt -check`, `init -backend=false -lockfile=readonly`, `validate`). No credentials, backend, plan or apply in CI.
- **C. AWS:** the sealed audit bucket with Object Lock, versioning, GOVERNANCE 1 day by default, public access blocked, SSE-S3, bucket-owner-enforced ownership and `prevent_destroy`; an IAM policy with exactly the S3 calls `seal-s3.ts` makes (no delete, no governance bypass). Secrets Manager secrets are created empty, so no value enters the state file, with a read-only policy for the prefix. Each part is created only when its inputs are set.
- **D. Twilio:** off unless `manage_twilio = true`. The demo number is imported by its SID and only its voice webhook is managed; no `phone_number` or `area_code` is ever set and `prevent_destroy` stops a release. A daily spend trigger (`totalprice` by `price`, `daily`) needs `spend_alert_url`. Apply is PLANNED.
- **E. State and inputs:** the local backend; `*.tfstate` and `*.tfvars` are git-ignored; no default holds an identifier, URL or secret.
- **F. Policy test:** `tests/infra/policy.test.ts` in the default `npm test` checks exact pins against the lock file, no secret versions, no number purchase, the bucket lock settings, the exact IAM action list, and no SIDs, numbers, account IDs or concrete URLs.
## Consequences
- The infrastructure is described and checked but no resource exists; R-01, R-04 and live verification of the seal stay with the owner.
- Subaccounts are not covered (no resource found in the provider).
- A remote state backend, a role or user to attach the policies to, and the spend-alert receiver are later decisions.
## Alternatives considered
- OpenTofu 1.13.14 (MPL-2.0): validates the same files; the requirements name Terraform.
- AWS only, Twilio as PLANNED text: leaves the webhook and spend alarm undescribed.
- Letting Terraform buy the number: an apply would spend money; the number is bought in the Console.
- `hashicorp/setup-terraform` in CI: a second way to run the CLI and another action to pin.
## Not verified
- Any plan or apply; the Twilio provider's import ID format; Terraform's licence fit beyond the text read (not legal advice).
