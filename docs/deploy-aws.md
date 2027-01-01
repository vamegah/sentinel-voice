# Deploying to AWS (decision 0026)
One EC2 server runs the whole service behind Caddy at `https://voice.aerobriefs.com` (Twilio) and `https://admin.aerobriefs.com` (dashboard). It is deployed the same way as CrisisLine: a one-time CloudFormation bootstrap, then two GitHub Actions workflows behind the approval of the GitHub environment `production`:
- **deploy** (`.github/workflows/deploy.yml`): runs after CI passes for a push to `main`, or by hand (Actions > deploy > Run workflow, branch `main`). It creates or updates the CloudFormation stack `sentinelvoice` (`deploy/aws/stack.yml`), builds the image once per commit and pushes it to ECR, stores the settings in SSM Parameter Store, and runs `deploy/aws/server-deploy.sh` on the server through SSM Run Command. There is no SSH.
- **destroy** (`.github/workflows/destroy.yml`): by hand only, type `sentinelvoice`. It can keep a snapshot of the data disk first.

AWS access is by GitHub OIDC: no AWS key is stored in GitHub. No setting value is written to this repository, the image, a log or a run summary.

Status: deployed once with the synthetic tenant and no Twilio number on 2026-12-31 (runs 53073691016 (stack created, image built and pushed to ECR, settings stored, server online in Systems Manager, server script ran: PostgreSQL initialized on the data disk, migrations and seed, Caddy, service and ticket receiver in Caddy's namespace; DNS not yet pointed), 53075543082 (after the two Cloudflare records: 403 from `https://voice.aerobriefs.com/twiml` for an unsigned call for an unknown account, and the admin server answering over HTTPS, so Caddy obtained both Let's Encrypt certificates) and 53080547177 (redesigned dashboard deployed, pull request #11); destroy run 53081119616 deleted the stack and the 14 parameters (no snapshot: synthetic data only); times in the runs are 2027-01-01 UTC), then destroyed. Not yet run: the hosting spike against the server, a reboot of the server, the snapshot path of destroy. The dashboard page loaded, but sign-in needs an identity provider, which the deployed tenant has none of. The same templates and workflow steps run for CrisisLine in this account (decision 0026 Context).

## 1. One-time AWS setup (owner, admin login)
1. Find the GitHub OIDC provider CrisisLine's bootstrap created: IAM console > Identity providers > `token.actions.githubusercontent.com`, copy its ARN (or `aws iam list-open-id-connect-providers --profile <admin profile>`). An account has only one; this stack reuses it and never changes or deletes it.
2. CloudFormation console, region us-east-1 > Create stack > With new resources > Upload `deploy/aws/bootstrap.yml`. Stack name `sentinelvoice-bootstrap`. Parameters: leave `CreateOidcProvider` at `false`, paste the ARN into `ExistingOidcProviderArn`, leave the rest. Acknowledge that it creates a named IAM role, then create.
3. Copy the `DeployRoleArn` output. Whenever `bootstrap.yml` changes, update this stack (Update > Replace current template).

## 2. GitHub settings (owner, once)
1. **Environment** `production` (Settings > Environments): required reviewer yourself, deployment branches limited to `main`, administrator bypass off. It is used by both workflows; `production-destroy` is no longer used and can be deleted.
2. **Variables** of `production`: `AWS_DEPLOY_ROLE_ARN` (the output above) and `SENTINEL_TENANT_SECRET_PREFIXES` (the demo tenant ID from `src/server/demo-tenant.ts` followed by `=demo/`). Optional ones are listed in `deploy/aws/env.production.example`.
3. **Secrets** of `production`: the twelve names in `deploy/aws/env.production.example`. For the hosting test every Twilio value is synthetic. Generate passwords and keys with `openssl rand -hex 24`; no spaces or quotes. The deploy stops before touching AWS, naming what is missing or malformed and never printing values.

## 3. First deploy
1. Actions > deploy > Run workflow, branch `main`, and approve `production`.
2. The run creates the stack (network, server, data disk, Elastic IP, ECR), builds and pushes the image, stores the settings, waits for the server in Systems Manager and runs the server script: PostgreSQL, migrations and seed, Caddy, the service and the ticket receiver. If the new version does not become ready, the previous image and settings start again and the run fails.
3. **DNS at Cloudflare:** the last step warns that the names do not point at the Elastic IP yet and prints the address. Add two A records, `voice` and `admin`, with proxy status **DNS only** (grey cloud), so Caddy can get its Let's Encrypt certificates. Then run the workflow again: it checks that an unsigned call for an unknown account at `https://voice.aerobriefs.com/twiml` gets 403 and that the dashboard answers.

If the first stack creation fails, the run prints the failed resources and their reasons. A stack left in `ROLLBACK_COMPLETE` is deleted and created again by the next run. A missing permission is fixed in `bootstrap.yml` and the bootstrap stack is updated.

## 4. Updating
Every push to `main` starts the deploy after CI; approve the `production` deployment to put that commit on the server, or reject it to skip. Deploy and destroy share one concurrency group, so only one runs at a time. A changed setting takes effect on the next deploy (run it by hand).

## 5. Hosting test
On your machine, `.env.spike` (git-ignored):
```
SPIKE_BASE_URL=https://voice.aerobriefs.com
SPIKE_ACCOUNT_SID=<the synthetic SID from the secrets>
SPIKE_AUTH_TOKEN=<the synthetic auth token from the secrets>
```
Then `npm run build` and `npm run spike:host` (add `-- --hold` to also check that the call cap ends a held call after about 300 s). All checks must print PASS before any real Twilio value goes into the settings. If an antivirus inspects TLS on your machine (Norton did on the development machine), run with the Windows certificate store: `$env:NODE_OPTIONS="--use-system-ca"; npm run spike:host`.

## 6. Local test of the stack
`deploy/aws/compose.yml` runs the same containers on a developer machine with `CADDYFILE=Caddyfile.local` (Caddy's own CA instead of Let's Encrypt), `VOICE_HOST=localhost`, a local `SENTINEL_PGDATA` path and a synthetic env file under `build/`. Result on 2026-12-29: image built; migrations and seed ran as the owner role; the service role's password set with `\getenv`; all four containers up; the spike, run in a container on Caddy's network, passed all checks including the 300 s call cap (`docs/implementation-status.md`). The server script itself is tested offline by `deploy/aws/test-rollback.sh` (rollback, success, missing password), which CI runs.

## 7. Removing everything
Actions > destroy > Run workflow, type `sentinelvoice`, keep "Snapshot the data disk" checked unless you want no copy, and approve `production`. It stops the service and PostgreSQL, snapshots the data disk, deletes the stack (server, **data disk with the database**, Elastic IP, ECR images, network) and the `/sentinelvoice/app/*` settings. Then remove the two A records at Cloudflare, and delete the snapshot in the EC2 console (Snapshots, tag `sentinelvoice:stack`) when you no longer need it. The bootstrap stack stays; delete `sentinelvoice-bootstrap` in the CloudFormation console if you no longer need the role (the OIDC provider belongs to CrisisLine's bootstrap and is not touched).

## 8. Going live after the hosting test (later, with R-01)
Replace the synthetic Twilio secrets with the real ones, raise `SENTINEL_MAX_CONCURRENT_CALLS` for the judging period, run the deploy, point the number's voice webhook at `https://voice.aerobriefs.com/twiml` and the spend trigger at `https://voice.aerobriefs.com/twilio/usage-trigger` (decision 0021).
