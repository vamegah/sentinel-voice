# 0010 Vault secret references on AWS Secrets Manager (T-047)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to E as recommended; no live AWS check).
## Context
The design resolves tenant secrets through `SecretsPort` from vault references. Until T-047 only `EnvSecrets` existed (decision 0005, item 8). Decision 0002 deferred the AWS SDK for secrets to this task. Contract details are in INT-38.
## Decision
- **A. Backend:** AWS Secrets Manager through `@aws-sdk/client-secrets-manager` 3.1197.0 (pinned, ledger row). Adapter `src/adapters/secrets/vault.ts`. Mock-tested only; no AWS account is used yet.
- **B. Selection:** `SENTINEL_SECRETS_BACKEND=env|aws`, default `env`. The demo stays on environment variables.
- **C. Region per tenant region:** `SENTINEL_SECRETS_AWS_US`, `_EU`, `_APAC` give the AWS region to read each tenant region's secrets from (T-046). A tenant whose region has none cannot resolve secrets. `aws` without any region is a configuration error.
- **D. Format:** `secret:<path>` maps to the secret name `<SENTINEL_SECRETS_NAME_PREFIX><path>` (default prefix `sentinelvoice/`). The secret holds one plain-text value (`SecretString`); JSON key/value secrets and `SecretBinary` are not used. The tenant path prefix rule of `EnvSecrets` applies unchanged.
- **E. Cache:** values are kept in memory for 5 minutes; failures are not cached. A rotated secret is picked up within 5 minutes.
- Every failure is `ExternalFailureError("secrets")` with no cause attached, so no secret name, ARN, account or AWS message reaches errors or logs. Credentials come from the standard AWS chain.
## Alternatives considered
- HashiCorp Vault: a second service to run and secure; the design and decision 0002 already point at AWS.
- JSON key/value secrets: one more parsing step and a key name in every reference, with no requirement for it.
- No cache: one AWS call per resolution, against AWS's own recommendation.
## Consequences
- Secret names are logged by AWS CloudTrail, so paths must hold no personal data or secrets (INT-38).
- The service identity needs `secretsmanager:GetSecretValue` on `<prefix>*` secrets only (and `kms:Decrypt` for a customer-managed key); this is not provisioned here (T-055).
