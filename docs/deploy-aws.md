# Deploying to AWS Lightsail (decision 0023)

One Lightsail instance runs the whole service behind Caddy at `https://voice.aerobriefs.com` (Twilio) and `https://admin.aerobriefs.com` (dashboard). Terraform in `infra/hosting/` creates and removes it; `deploy/aws/deploy.sh` puts a commit on it. No credential is ever written to this repository, Terraform state, an image or a log.

Status: the stack (`deploy/aws/`) was built and tested on the developer machine with synthetic data (section 8). Nothing has been created in AWS yet. The first run is the hosting spike: synthetic tenant only, no Twilio number.

## 1. Before the first apply (owner)

1. **AWS credentials** as a named profile on your machine. Use an IAM user, not the root user:
   - In IAM, create the user `sentinelvoice` with no console access and attach the policy in [`infra/hosting/iam-policy.json`](../infra/hosting/iam-policy.json). It allows Lightsail reads, and only the Lightsail writes this module needs, all limited to `us-east-1`, plus record changes in one Route 53 hosted zone. Replace `<YOUR_ZONE_ID>` with the zone ID of `aerobriefs.com`; if its DNS is not in Route 53, delete the two `Route53...` statements. Action names checked against the AWS Service Authorization Reference on 2026-12-29 (INT-49).
   - Create one access key for "Command Line Interface", then run `aws configure --profile sentinelvoice` and check it with `aws sts get-caller-identity --profile sentinelvoice`.
   - Not verified until the first `plan` and `apply`: that Terraform needs no other action. If AWS reports `AccessDenied`, add only the named action rather than `lightsail:*`.
   - Delete the access key after `terraform destroy` or when the contest ends.
2. **SSH key** for the instance, kept on your machine only: `ssh-keygen -t ed25519 -f $HOME\.ssh\sentinelvoice`. Terraform imports only `sentinelvoice.pub`.
3. **Your public IPv4 address**, for SSH access (for example from https://checkip.amazonaws.com), written as `x.x.x.x/32`.
4. **Check the bundle and image IDs** the module uses (`small_3_0`, `ubuntu_24_04`), because Lightsail IDs change over time:
   ```powershell
   aws lightsail get-bundles --region us-east-1 --profile sentinelvoice --query "bundles[?bundleId=='small_3_0'].[bundleId,price,ramSizeInGb,isActive]"
   aws lightsail get-blueprints --region us-east-1 --profile sentinelvoice --query "blueprints[?blueprintId=='ubuntu_24_04'].[blueprintId,isActive]"
   ```
   If either is missing or inactive, pick the current 2 GB Linux bundle or Ubuntu LTS blueprint and set `bundle_id` or `blueprint_id` in `terraform.tfvars`.
5. **Push the commit** to GitHub and note its full SHA (`git rev-parse HEAD`). The instance downloads `deploy/aws/bootstrap.sh` from GitHub at that commit on first boot.

## 2. Create the instance (Terraform)

Write `infra/hosting/terraform.tfvars` (git-ignored; holds no secret):
```hcl
ssh_public_key   = "<contents of sentinelvoice.pub>"
ssh_allowed_cidr = "<your IPv4>/32"
git_commit       = "<full 40-character SHA>"
# route53_zone_id = "<hosted zone ID>"   # only if aerobriefs.com is in Route 53
```
Run Terraform from the pinned image (the same one as CI), with your AWS profile mounted read-only:
```powershell
$img = "hashicorp/terraform:1.17.3@sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f"
$run = { docker run --rm -it -v "${PWD}\infra\hosting:/m" -v "$env:USERPROFILE\.aws:/root/.aws:ro" -e AWS_PROFILE=sentinelvoice -w /m $img @args }
& $run init -lockfile=readonly
& $run plan -out tfplan
& $run apply tfplan
& $run output
```
Read the plan before applying: it should create a key pair, an instance, a static IP and its attachment, the firewall ports (22 for your address, 80 and 443 for everyone), a data disk and its attachment, and two DNS records if `route53_zone_id` is set. Cost: about $12 per month for the instance plus snapshots and the 8 GB disk (INT-49).

## 3. DNS

If the domain is not in Route 53, add two A records at your DNS provider, both pointing at `static_ip` from `terraform output`: `voice.aerobriefs.com` and `admin.aerobriefs.com`. Caddy gets the Let's Encrypt certificates on the first request once these resolve.

## 4. Wait for the first boot

```powershell
ssh -i $HOME\.ssh\sentinelvoice ubuntu@<static_ip> "sudo tail -n 5 /var/log/sentinelvoice-bootstrap.log"
```
Wait until it shows `bootstrap done ... at <SHA>` (a few minutes: package installs, disk format, clone).

## 5. Put the settings on the instance

1. Copy `deploy/aws/env.production.example` to a file **outside the repository** and fill in every `<...>`. For the spike, every Twilio value is synthetic: a made-up Account SID (`AC` and 32 hex characters) and a made-up auth token. Generate passwords and keys with `openssl rand -hex 24` (no spaces or quotes in values).
2. Copy it up and install it readable by root only, then remove the copy:
   ```powershell
   scp -i $HOME\.ssh\sentinelvoice <your env file> ubuntu@<static_ip>:/tmp/sv.env
   ssh -i $HOME\.ssh\sentinelvoice ubuntu@<static_ip> "sudo install -m 600 -o root -g root /tmp/sv.env /opt/sentinelvoice/.env.production && shred -u /tmp/sv.env"
   ```

## 6. Deploy a commit

```powershell
ssh -i $HOME\.ssh\sentinelvoice ubuntu@<static_ip> "sudo /opt/sentinelvoice/app/deploy/aws/deploy.sh <full SHA>"
```
It builds the image on the instance, starts PostgreSQL (data on the separate disk) and Caddy, runs the migrations and seeds the tenant from the env file, sets the service role's password, and starts the service and the ticket receiver. Run it again with a newer pushed SHA to update; it is safe to repeat. Logs:
```powershell
ssh -i $HOME\.ssh\sentinelvoice ubuntu@<static_ip> "cd /opt/sentinelvoice/app/deploy/aws && sudo docker compose --env-file /opt/sentinelvoice/.env.production -f compose.yml logs --tail 100 app tickets caddy"
```

## 7. Run the hosting spike

On your machine, `.env.spike` (git-ignored):
```
SPIKE_BASE_URL=https://voice.aerobriefs.com
SPIKE_ACCOUNT_SID=<the synthetic SID from the env file>
SPIKE_AUTH_TOKEN=<the synthetic auth token from the env file>
```
Then `npm run build` and `npm run spike:host` (add `-- --hold` to also check that the call cap ends a held call after about 300 s). All checks must print PASS before any real Twilio value goes into the env file.

If your machine runs an antivirus that inspects TLS (Norton did on the development machine: it replaces server certificates with its own), Node rejects the connection. Run with the Windows certificate store instead: `$env:NODE_OPTIONS="--use-system-ca"; npm run spike:host`.

## 8. Test the stack locally first (done 2026-12-29)

The same Compose file runs on a developer machine with `CADDYFILE=Caddyfile.local` (Caddy's own CA instead of Let's Encrypt), `VOICE_HOST=localhost`, a local `SENTINEL_PGDATA` path and a synthetic env file under `build/`. Result on 2026-12-29: image built; migrations and seed ran as the owner role; the service role's password set with `\getenv`; all four containers up; the spike, run in a container on Caddy's network, passed checks 1 to 5 (see `docs/implementation-status.md`).

## 9. Remove everything

```powershell
& $run destroy
```
This deletes the instance, **the data disk with the database**, the static IP, the key pair, the firewall rules and the Route 53 records it created. Remove DNS records you added by hand. Check the Lightsail console for snapshots left behind and delete them if you no longer need them (whether automatic snapshots are removed with the instance is not verified).

## 10. Going live after the spike (later, with R-01)

Replace the synthetic Twilio values with the real ones, raise `SENTINEL_MAX_CONCURRENT_CALLS` for the judging period, run `deploy.sh` again, point the number's voice webhook at `https://voice.aerobriefs.com/twiml` and the spend trigger at `https://voice.aerobriefs.com/twilio/usage-trigger` (decision 0021).
