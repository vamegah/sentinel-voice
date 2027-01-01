# infra/bootstrap: one-time AWS setup for the gated GitHub deploy (decision 0024)

Run once with an admin login (it creates IAM resources). It creates:
- the GitHub OIDC identity provider (`token.actions.githubusercontent.com`, audience `sts.amazonaws.com`), unless `github_oidc_provider_arn` names an existing one (an account has at most one; CrisisLine's bootstrap may own it), which is then only read;
- the S3 bucket `sentinelvoice-tfstate-<account ID>` for `infra/hosting` state (versioning, public access blocked, SSE-S3, TLS only);
- role `sentinelvoice-plan`: trusted only for jobs on `main` without an environment; Lightsail reads in `us-east-1` and state reads;
- role `sentinelvoice-deploy`: trusted only for jobs in the GitHub environments `production` and `production-destroy`; the Lightsail writes `infra/hosting` needs, opening and closing SSH, and state writes.

Both roles deny `lightsail:GetInstanceAccessDetails`, which would return a temporary SSH key. Steps: `docs/deploy-aws.md` section 1. Local state here is git-ignored; this module holds no secrets.
