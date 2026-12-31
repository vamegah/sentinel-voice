#!/usr/bin/env bash
# Deploys a commit on the Lightsail instance (decision 0023). Run over SSH as root:
#   sudo /opt/sentinelvoice/app/deploy/aws/deploy.sh <40-character commit SHA>
# Steps: check the env file and the data disk; check out the commit; build the image; start PostgreSQL and Caddy;
# run the migrations and the tenant seed as the owner role; set the service role's password from the env file;
# start the service and the ticket receiver. Running it again with the same or another commit is safe.
# Prints no setting values. The env file stays on the instance only.
set -euo pipefail
COMMIT="${1:?usage: deploy.sh <commit sha>}"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "SV-DEPLOY-001 commit must be a full 40-character SHA"; exit 2; }
APP=/opt/sentinelvoice/app
ENV_FILE="${SENTINEL_ENV_FILE:-/opt/sentinelvoice/.env.production}"
[[ -f "$ENV_FILE" ]] || { echo "SV-DEPLOY-002 $ENV_FILE is missing; copy it first (docs/deploy-aws.md)"; exit 2; }
[[ "$(stat -c %a "$ENV_FILE")" == "600" ]] || { echo "SV-DEPLOY-003 $ENV_FILE must have mode 600"; exit 2; }
if [[ "${SENTINEL_LOCAL_TEST:-}" != "1" ]]; then
  mountpoint -q /srv/sentinel-data || { echo "SV-DEPLOY-004 the data disk is not mounted at /srv/sentinel-data"; exit 2; }
  git -C "$APP" fetch --quiet origin
  git -C "$APP" checkout --quiet --detach "$COMMIT"
fi

cd "$APP/deploy/aws"
export SENTINEL_ENV_FILE="$ENV_FILE"
export SENTINEL_IMAGE_TAG="${COMMIT:0:12}"
compose() { docker compose --env-file "$ENV_FILE" -f compose.yml "$@"; }

echo "deploy: building ${SENTINEL_IMAGE_TAG}"
compose build app
compose up -d --wait postgres
compose up -d caddy
echo "deploy: migrations and tenant seed"
compose run --rm --no-deps app node dist/scripts/dev/seed-demo-tenant.js
echo "deploy: service role password"
# The password is passed by name (-e VAR) and read inside the container with \getenv, so it never appears on a
# command line. The env file holds KEY=value lines; values must not contain spaces or quotes.
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
compose exec -T -e SENTINEL_APP_DB_PASSWORD postgres psql -q -v ON_ERROR_STOP=1 -U sentinel_owner -d sentinelvoice <<'SQL'
\getenv pw SENTINEL_APP_DB_PASSWORD
\if :{?pw}
ALTER ROLE sentinel_app PASSWORD :'pw';
\else
\echo SV-DEPLOY-005 SENTINEL_APP_DB_PASSWORD is not set
\quit 2
\endif
SQL
echo "deploy: starting the service"
# The app and the ticket receiver share Caddy's network namespace. Recreating the three together means none of them
# is left attached to a namespace from an earlier Caddy container.
compose up -d --force-recreate caddy app tickets

if [[ "${SENTINEL_LOCAL_TEST:-}" != "1" ]]; then
  # After a reboot, Docker restarts the containers on its own, but the shared namespace can come up out of order.
  # This unit recreates the three, with the image tag of this deploy, once Docker is up. No setting values in it.
  install -m 600 /dev/null /opt/sentinelvoice/deploy.env
  printf 'SENTINEL_ENV_FILE=%s\nSENTINEL_IMAGE_TAG=%s\n' "$ENV_FILE" "$SENTINEL_IMAGE_TAG" >/opt/sentinelvoice/deploy.env
  cat >/etc/systemd/system/sentinelvoice.service <<UNIT
[Unit]
Description=SentinelVoice containers (recreate Caddy, app and ticket receiver together after boot)
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=/opt/sentinelvoice/deploy.env
WorkingDirectory=$APP/deploy/aws
ExecStart=/usr/bin/docker compose --env-file \${SENTINEL_ENV_FILE} -f compose.yml up -d --force-recreate caddy app tickets

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable sentinelvoice.service >/dev/null
fi
compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'
echo "deploy: done at ${SENTINEL_IMAGE_TAG}"
