# infra/hosting: AWS Lightsail hosting (decision 0023)

Creates the Lightsail instance that runs the whole service, its static IP, firewall ports (22 for the owner's address, 80 and 443 for everyone), a separate data disk for PostgreSQL, an imported SSH key pair and, if the domain is in Route 53, the A records for `voice.aerobriefs.com` and `admin.aerobriefs.com`.

Separate from `infra/` (audit bucket, secrets), with its own state, so `terraform destroy` here removes the hosting only.

- Steps, including the commands: `docs/deploy-aws.md`.
- IAM policy for the IAM user that runs Terraform: `iam-policy.json` (Lightsail reads and the needed writes in `us-east-1` only; Route 53 changes in one hosted zone).
- Holds no secret: the key pair imports the public key only, and service settings are copied to the instance by hand.
- Checked offline: `terraform fmt -check`, `init -backend=false -lockfile=readonly` and `validate` (CI job `terraform`); safety rules in `tests/infra/hosting-policy.test.ts`. Plan and apply need the owner's AWS credentials and have not run yet.
