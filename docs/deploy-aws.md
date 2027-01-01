# Deploying to AWS Lightsail (decisions 0023 and 0024)

One Lightsail instance runs the whole service behind Caddy at `https://voice.aerobriefs.com` (Twilio) and `https://admin.aerobriefs.com` (dashboard). It is created, updated and removed by two GitHub Actions workflows behind an approval gate:

- **deploy** (`.github/workflows/deploy.yml`): Actions > deploy > Run workflow. Mode `infra-and-app` shows a Terraform plan, then waits for your approval in the environment `production` before applying it and deploying the app. Mode `app-only`, and every push to `main`, deploy the app only, also after your approval.
- **destroy** (`.github/workflows/destroy.yml`): Actions > destroy > Run workflow, type `destroy sentinelvoice`. It shows the destroy plan, then waits for your approval in the environment `production-destroy`.

AWS access is by GitHub OIDC: no AWS key is stored in GitHub. No credential is ever written to this repository, Terraform state, an image, a log or a public run summary.

Status: the stack (`deploy/aws/`) was built and tested on the developer machine with synthetic data (section 6). Nothing has been created in AWS or run in Actions yet. The first deploy is the hosting spike: synthetic tenant only, no Twilio number.

## 1. One-time AWS setup (owner, admin login)

`infra/bootstrap/` creates the Terraform state bucket and the two roles the workflows use, and the GitHub OIDC identity provider if the account has none (decision 0024 A). It needs a login that may create IAM roles, such as an administrator profile; the `sentinelvoice` IAM user cannot.

An AWS account has at most one provider for `token.actions.githubusercontent.com`. If another project already created it in this account (CrisisLine's `crisisline-bootstrap` stack does by default), pass its ARN: this module then only reads it and never changes or deletes it. Find it with `aws iam list-open-id-connect-providers --profile <admin profile>`, and add `-var "github_oidc_provider_arn=<that ARN>"` to the `plan` line below. Leave the `-var` out only if the account has no such provider.

```powershell
$img = "hashicorp/terraform:1.17.3@sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f"
$boot = { docker run --rm -it -v "${PWD}\infra\bootstrap:/m" -v "$env:USERPROFILE\.aws:/root/.aws:ro" -e AWS_PROFILE=<admin profile> -w /m $img @args }
& $boot init -lockfile=readonly
& $boot plan -out tfplan
& $boot apply tfplan
& $boot output
```
The plan should create one S3 bucket with its versioning, encryption, public access block, ownership and policy, and two roles with one inline policy each, plus the OIDC provider only when no ARN was passed. With an ARN it must show no change to the provider, and a later `destroy` of this module leaves the provider in place. Keep the three outputs for section 2. The bootstrap state stays in `infra/bootstrap/` on your machine (git-ignored).

The workflows use these roles, not the `sentinelvoice` IAM user. That user and `infra/hosting/iam-policy.json` remain only for running Terraform by hand; you may delete its access key.

## 2. GitHub settings (owner, once)

1. **Environments** (Settings > Environments > New environment), create `production` and `production-destroy`. For each:
   - Required reviewers: add yourself.
   - Deployment branches and tags: Selected branches and tags, add `main`.
   - Turn off "Allow administrators to bypass configured protection rules".
2. **Environment secrets** in `production` only (with the GitHub CLI, from the repository folder):
   ```powershell
   Get-Content $HOME\.ssh\sentinelvoice -Raw | gh secret set LIGHTSAIL_SSH_PRIVATE_KEY --env production
   Get-Content <path to your filled-in env file outside the repository> -Raw | gh secret set PRODUCTION_ENV_FILE --env production
   ```
   The env file is `deploy/aws/env.production.example` with every `<...>` filled in. The `app` job checks it with `deploy/aws/check-env.mjs` before it leaves the runner (every template key present once, no `<...>` left, no spaces, quotes or carriage returns) and stops with the failing key names, never values. On the instance the previous env file is kept as `.env.production.prev` and put back if `deploy.sh` fails; the code is not rolled back. For the spike, every Twilio value is synthetic: a made-up Account SID (`AC` and 32 hex characters) and a made-up auth token. Generate passwords and keys with `openssl rand -hex 24`; no spaces or quotes in values.
3. **Repository variables** (not secret):
   ```powershell
   gh variable set AWS_PLAN_ROLE_ARN   --body "<plan_role_arn output>"
   gh variable set AWS_DEPLOY_ROLE_ARN --body "<deploy_role_arn output>"
   gh variable set TF_STATE_BUCKET     --body "<state_bucket output>"
   gh variable set SSH_PUBLIC_KEY      --body (Get-Content $HOME\.ssh\sentinelvoice.pub -Raw).Trim()
   gh secret set SSH_ALLOWED_CIDR      --body "<your IPv4>/32"
   ```
   `SSH_ALLOWED_CIDR` is a repository **secret**, not a variable: workflow logs of a public repository are public, and GitHub masks secrets in them but prints variables. It keeps SSH open to you permanently; the deploy job opens SSH to the runner only for the length of a deploy. Terraform also marks the range sensitive, so it does not appear in plan output.

## 3. First deploy

1. Actions > deploy > Run workflow, mode `infra-and-app`, branch `main`.
2. Read the plan in the `plan` job's summary: a key pair, an instance, a static IP and its attachment, the firewall ports (22 for your range, 80 and 443 for everyone), a data disk and its attachment. Cost: about $12 per month for the instance plus snapshots and the 8 GB disk (INT-49).
3. Approve the `production` deployment. The `apply` job plans again from the same commit and state and applies it; the `app` job then waits for the first boot, copies the env file, runs `deploy/aws/deploy.sh` for this commit and closes SSH again.
4. **DNS at Cloudflare** (the domain's DNS is there): after `apply`, add two A records, `voice` and `admin`, pointing at the static IP (Lightsail console, or the `apply` job's log), with proxy status **DNS only** (grey cloud), so Caddy can get its Let's Encrypt certificates directly. The first run's smoke check fails until then. After adding the records, run the workflow again in mode `app-only`: it recreates Caddy, which then gets the certificates, and the smoke check expects 403 from an unsigned call for an unknown account at `https://voice.aerobriefs.com/twiml`.

## 4. Updating

Every push to `main` starts the `deploy` workflow; approve the `production` deployment to put that commit on the instance (mode `app-only`), or reject it to skip. All deploy and destroy runs share one concurrency group, so only one runs at a time; GitHub keeps at most one run waiting in the group, so a newer run can replace an older one that is still waiting for approval. Approve the newest run. A changed env file: update the `PRODUCTION_ENV_FILE` secret, then run `app-only`. Infrastructure changes in `infra/hosting/`: run mode `infra-and-app`. A new commit never replaces the instance (`ignore_changes = [user_data]`, decision 0024 F).

## 5. Hosting spike

On your machine, `.env.spike` (git-ignored):
```
SPIKE_BASE_URL=https://voice.aerobriefs.com
SPIKE_ACCOUNT_SID=<the synthetic SID from the env file>
SPIKE_AUTH_TOKEN=<the synthetic auth token from the env file>
```
Then `npm run build` and `npm run spike:host` (add `-- --hold` to also check that the call cap ends a held call after about 300 s). All checks must print PASS before any real Twilio value goes into the env file. If an antivirus inspects TLS on your machine (Norton did on the development machine), run with the Windows certificate store: `$env:NODE_OPTIONS="--use-system-ca"; npm run spike:host`.

## 6. Local test of the stack (done 2026-12-29)

The same Compose file runs on a developer machine with `CADDYFILE=Caddyfile.local` (Caddy's own CA instead of Let's Encrypt), `VOICE_HOST=localhost`, a local `SENTINEL_PGDATA` path and a synthetic env file under `build/`. Result on 2026-12-29: image built; migrations and seed ran as the owner role; the service role's password set with `\getenv`; all four containers up; the spike, run in a container on Caddy's network, passed all checks including the 300 s call cap (`docs/implementation-status.md`).

## 7. Removing everything

Actions > destroy > Run workflow, type `destroy sentinelvoice`, read the destroy plan, approve `production-destroy`. This deletes the instance, **the data disk with the database**, the static IP, the key pair and the firewall rules. Then remove the two DNS records at Cloudflare, and check the Lightsail console for snapshots left behind (whether automatic snapshots go with the instance is not verified). The bootstrap resources stay; to remove them too, run `& $boot destroy` from section 1 after emptying the state bucket.

## 8. Running Terraform by hand (optional)

With the `sentinelvoice` IAM user (policy `infra/hosting/iam-policy.json`) and the same variables in `infra/hosting/terraform.tfvars` (git-ignored):
```powershell
$run = { docker run --rm -it -v "${PWD}\infra\hosting:/m" -v "$env:USERPROFILE\.aws:/root/.aws:ro" -e AWS_PROFILE=sentinelvoice -w /m $img @args }
& $run init -lockfile=readonly -backend-config="bucket=<state_bucket output>"
& $run plan
```
That user has no access to the state bucket; add `s3:ListBucket` on the bucket and `s3:GetObject`, `s3:PutObject` on `hosting/terraform.tfstate` and Get, Put and Delete on `hosting/terraform.tfstate.tflock` if you need hand runs. If the AWS CLI on Windows fails with `CERTIFICATE_VERIFY_FAILED` behind an antivirus, export the Windows trusted roots to a PEM file and set `AWS_CA_BUNDLE` to it.

## 9. Going live after the spike (later, with R-01)

Replace the synthetic Twilio values in the env file with the real ones and update the `PRODUCTION_ENV_FILE` secret, raise `SENTINEL_MAX_CONCURRENT_CALLS` for the judging period, run `app-only`, point the number's voice webhook at `https://voice.aerobriefs.com/twiml` and the spend trigger at `https://voice.aerobriefs.com/twilio/usage-trigger` (decision 0021).
