# Infrastructure (T-055, decision 0020)

Terraform for the AWS and Twilio resources the service uses. **Validated offline only: nothing has been planned
or applied.** A plan or apply needs credentials, may cost money and waits for the owner's approval.

| File | What | Status |
|---|---|---|
| `versions.tf` | Terraform 1.17.3, `hashicorp/aws` 6.75.0, `twilio/twilio` 0.18.46, exact pins; `.terraform.lock.hcl` holds the checksums | Validated |
| `s3.tf` | Sealed audit bucket (decision 0008): Object Lock, versioning, GOVERNANCE 1 day by default, no public access, SSE-S3, `prevent_destroy`; IAM policy with exactly the calls `seal-s3.ts` makes, no delete | Validated; not applied |
| `secrets.tf` | Empty Secrets Manager secrets under `sentinelvoice/` (decision 0010); values are set outside Terraform so they never enter the state file; read-only IAM policy | Validated; not applied |
| `twilio.tf` | Demo number's voice webhook, imported (never bought), and a daily spend trigger (R-04); off unless `manage_twilio = true` | Validated; apply PLANNED (provider is an unmaintained pilot, INT-23) |

## Check the files (no credentials, no cloud calls)

With Docker, from the repository root (PowerShell):

```
$tf = 'hashicorp/terraform:1.17.3@sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f'
docker run --rm -v "${PWD}\infra:/infra" -w /infra $tf fmt -check -recursive
docker run --rm -v "${PWD}\infra:/infra" -w /infra $tf init -backend=false -input=false
docker run --rm -v "${PWD}\infra:/infra" -w /infra $tf validate
```

`init` downloads the two providers from the Terraform registry. `npm test` also runs `tests/infra/policy.test.ts`.

## Inputs

Set in a git-ignored `*.tfvars` file or `TF_VAR_*` variables; never commit account IDs, SIDs, numbers or URLs.
State files (`*.tfstate`) are git-ignored too. See `variables.tf` for each input and its checks.

## Before the first apply (owner)

- AWS credentials from the standard chain, for an account you approve; choose a bucket name.
- Check the Twilio provider's import ID format for `twilio_api_accounts_incoming_phone_numbers` (UNVERIFIED), run
  `plan` and read it before `apply`. A spend trigger needs `spend_alert_url`; point it at `<SENTINEL_PUBLIC_BASE_URL>/twilio/usage-trigger` (decision 0021: alert only, never blocks calls).
- Terraform is under the Business Source License 1.1; this is internal use. Not legal advice.
