#!/bin/bash
# Runs ON the EC2 server, sent by .github/workflows/deploy.yml through SSM Run Command (decision 0026; same design
# as CrisisLine's server-deploy.sh). Ships inside the image at /opt/sentinelvoice/server-deploy.sh.
# Usage: server-deploy.sh IMAGE_URI VOICE_HOST ADMIN_HOST STACK REGION
# - Settings come from SSM Parameter Store /STACK/app/* into a root-only env file; the fixed values (addresses,
#   database URLs built from the two passwords, loopback receiver URLs) are added here.
# - PostgreSQL (data on the separate disk) starts first; migrations and the demo tenant seed run as the owner role
#   with the new image; the service role's password is set from the settings.
# - Caddy owns the network namespace and publishes 80 and 443. The app and the ticket receiver join it, so they
#   talk over loopback: the per-address limit trusts X-Forwarded-For only from loopback (F-08, INT-52) and the demo
#   ticket receiver URL is a loopback http address.
# - The new image starts only after the old one stops; if it does not answer an unsigned call for an unknown
#   account with 403, the previous image and its settings start again and the script fails. Migrations are not
#   rolled back.
# Never prints setting values.
set -euo pipefail
IMAGE="$1"; VOICE_HOST="$2"; ADMIN_HOST="$3"; STACK="$4"; REGION="$5"
# Pinned by digest, the same as deploy/aws/compose.yml (DEPENDENCIES.md).
CADDY_IMAGE="caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0"
POSTGRES_IMAGE="postgres:17.12-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57"
ETC=/etc/sentinelvoice
DATA=/srv/sentinel-data
NET=sentinelvoice
PG=sentinelvoice-postgres
CADDY=sentinelvoice-caddy
APP=sentinelvoice-app
TICKETS=sentinelvoice-tickets

mountpoint -q "$DATA" || { echo "SV-DEPLOY-004 the data disk is not mounted at $DATA"; exit 1; }
install -d -m 700 "$ETC"

echo "logging in to ECR and pulling the image"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "${IMAGE%%/*}" >/dev/null
docker pull --quiet "$IMAGE" >/dev/null

echo "writing settings"
umask 077
NEW_ENV="$ETC/app.env.new"
{
  echo "VOICE_HOST=$VOICE_HOST"
  echo "ADMIN_HOST=$ADMIN_HOST"
  echo "SENTINEL_PUBLIC_BASE_URL=https://$VOICE_HOST"
  echo "SENTINEL_ADMIN_PUBLIC_URL=https://$ADMIN_HOST"
  echo "SENTINEL_SECRET_DEMO_TICKET_URL=http://127.0.0.1:8787/tickets"
  echo "SENTINEL_SECRET_DEMO_NOTICE_URL=http://127.0.0.1:8787/notices"
  aws ssm get-parameters-by-path --region "$REGION" --path "/$STACK/app/" --with-decryption --recursive \
    --query 'Parameters[].[Name,Value]' --output text | while IFS=$'\t' read -r name value; do
      printf '%s=%s\n' "${name##*/}" "$value"
    done
} > "$NEW_ENV"
# The two database URLs are built from the passwords, so the passwords are stored once.
POSTGRES_PASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$NEW_ENV")"
SENTINEL_APP_DB_PASSWORD="$(sed -n 's/^SENTINEL_APP_DB_PASSWORD=//p' "$NEW_ENV")"
if [ -z "$POSTGRES_PASSWORD" ] || [ -z "$SENTINEL_APP_DB_PASSWORD" ]; then
  echo "SV-DEPLOY-005 POSTGRES_PASSWORD and SENTINEL_APP_DB_PASSWORD must be set"
  rm -f "$NEW_ENV"
  exit 1
fi
{
  echo "SENTINEL_OWNER_DATABASE_URL=postgresql://sentinel_owner:$POSTGRES_PASSWORD@postgres:5432/sentinelvoice"
  echo "DATABASE_URL=postgresql://sentinel_app:$SENTINEL_APP_DB_PASSWORD@postgres:5432/sentinelvoice"
} >> "$NEW_ENV"
# Keep the settings the running version started with, so a rollback can use them again.
HAD_ENV=false
if [ -f "$ETC/app.env" ]; then cp -p "$ETC/app.env" "$ETC/app.env.previous"; HAD_ENV=true; fi
mv "$NEW_ENV" "$ETC/app.env"
echo "settings: $(cut -d= -f1 "$ETC/app.env" | sort | tr '\n' ' ')"
restore_settings() {
  if [ "$HAD_ENV" = true ]; then
    mv "$ETC/app.env" "$ETC/app.env.failed"
    cp -p "$ETC/app.env.previous" "$ETC/app.env"
    echo "restored the previous settings"
  fi
}

# PostgreSQL gets only its own three settings, not the service's secrets.
printf 'POSTGRES_DB=sentinelvoice\nPOSTGRES_USER=sentinel_owner\nPOSTGRES_PASSWORD=%s\n' "$POSTGRES_PASSWORD" > "$ETC/postgres.env"
docker run --rm --entrypoint cat "$IMAGE" /opt/sentinelvoice/Caddyfile > "$ETC/Caddyfile"
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
RUNNING="$(docker ps --format '{{.Names}}')"

if ! grep -qx "$PG" <<<"$RUNNING"; then
  echo "starting PostgreSQL"
  docker rm -f "$PG" >/dev/null 2>&1 || true
  # Health over TCP: during first-time initialization the image's temporary server listens on the socket only.
  docker run -d --name "$PG" --restart unless-stopped --network "$NET" --network-alias postgres \
    --env-file "$ETC/postgres.env" -v "$DATA/pgdata:/var/lib/postgresql/data" \
    --health-cmd "pg_isready -h 127.0.0.1 -U sentinel_owner -d sentinelvoice" --health-interval 2s --health-retries 60 \
    --log-opt max-size=20m --log-opt max-file=5 "$POSTGRES_IMAGE" >/dev/null
fi
for _ in $(seq 1 90); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$PG" 2>/dev/null || true)" = healthy ] && break
  sleep 2
done
[ "$(docker inspect -f '{{.State.Health.Status}}' "$PG")" = healthy ] || { echo "SV-DEPLOY-006 PostgreSQL did not become healthy"; restore_settings; exit 1; }

echo "migrations and tenant seed"
if ! docker run --rm --network "$NET" --env-file "$ETC/app.env" "$IMAGE" node dist/scripts/dev/seed-demo-tenant.js; then
  echo "SV-DEPLOY-007 migrations or seed failed; the running version is unchanged"
  restore_settings
  exit 1
fi
echo "service role password"
# Passed by name (-e VAR) and read inside the container with \getenv, so it never appears on a command line.
export SENTINEL_APP_DB_PASSWORD
docker exec -i -e SENTINEL_APP_DB_PASSWORD "$PG" psql -q -v ON_ERROR_STOP=1 -U sentinel_owner -d sentinelvoice <<'SQL'
\getenv pw SENTINEL_APP_DB_PASSWORD
\if :{?pw}
ALTER ROLE sentinel_app PASSWORD :'pw';
\else
\echo SV-DEPLOY-005 SENTINEL_APP_DB_PASSWORD is not set
\quit 2
\endif
SQL

start_caddy() {
  docker rm -f "$CADDY" >/dev/null 2>&1 || true
  docker run -d --name "$CADDY" --restart unless-stopped --network "$NET" -p 80:80 -p 443:443 \
    -e VOICE_HOST="$VOICE_HOST" -e ADMIN_HOST="$ADMIN_HOST" \
    -v "$ETC/Caddyfile:/etc/caddy/Caddyfile:ro" -v caddy_data:/data -v caddy_config:/config \
    --log-opt max-size=20m --log-opt max-file=5 "$CADDY_IMAGE" >/dev/null
}
if ! grep -qx "$CADDY" <<<"$RUNNING"; then echo "starting Caddy"; start_caddy; fi

PREVIOUS=""
[ -f "$ETC/current-image" ] && PREVIOUS="$(cat "$ETC/current-image")"

start_app() {
  docker rm -f "$APP" "$TICKETS" >/dev/null 2>&1 || true
  docker run -d --name "$APP" --restart unless-stopped --network "container:$CADDY" --env-file "$ETC/app.env" \
    -e SENTINEL_HOST=127.0.0.1 -e SENTINEL_PORT=8000 -e SENTINEL_ADMIN_PORT=8001 -e SENTINEL_SERVICE_ROLE=all \
    -e SENTINEL_SESSION_STORE=memory -e SENTINEL_JOBS=loop -e TAC_ANALYTICS_DISABLED=true \
    --log-opt max-size=20m --log-opt max-file=5 "$1" >/dev/null
  docker run -d --name "$TICKETS" --restart unless-stopped --network "container:$CADDY" --env-file "$ETC/app.env" \
    --log-opt max-size=20m --log-opt max-file=5 "$1" node dist/scripts/dev/ticket-receiver.js >/dev/null
}

# Ready means: the voice server refuses an unsigned call for an unknown account with 403 (the deploy smoke check,
# decision 0024 C) and the admin server answers below 500. The all-zero Account SID is built here.
ready() {
  local check
  check="const z='0'.repeat(32);const body=new URLSearchParams({AccountSid:'AC'+z,CallSid:'CA'+z,From:'+15005550100'});"
  check="$check Promise.all([fetch('http://127.0.0.1:8000/twiml',{method:'POST',body}),fetch('http://127.0.0.1:8001/')])"
  check="$check .then(([v,a])=>process.exit(v.status===403&&a.status<500?0:1)).catch(()=>process.exit(1))"
  for _ in $(seq 1 30); do
    if docker exec "$APP" node -e "$check" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

echo "starting $IMAGE"
start_app "$IMAGE"
if ! ready; then
  echo "new image did not become ready; last log lines:"
  docker logs --tail 20 "$APP" 2>&1 | sed -E 's/(TOKEN|KEY|SECRET|PASSWORD|postgresql:)[^ ]*/[redacted]/g' || true
  if [ -n "$PREVIOUS" ]; then
    # Back to the previous image AND its settings: new settings alone can stop the service from starting.
    restore_settings
    echo "rolling back to $PREVIOUS"
    start_app "$PREVIOUS"
    if ready; then echo "rollback ready: the previous version is running again"; else echo "rollback also failed"; fi
  fi
  exit 1
fi
echo "$IMAGE" > "$ETC/current-image"
docker exec "$CADDY" caddy reload --config /etc/caddy/Caddyfile >/dev/null

# After a reboot Docker restarts the containers on its own, but the app and the ticket receiver can start before
# Caddy's namespace exists. This unit restarts them after Caddy once Docker is up. No setting values in it.
cat > /etc/systemd/system/sentinelvoice.service <<UNIT
[Unit]
Description=SentinelVoice containers (restart the app and ticket receiver after Caddy, after boot)
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'docker start $PG && docker restart $CADDY && docker restart $APP $TICKETS'

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable sentinelvoice.service >/dev/null

docker image prune -af --filter "until=168h" >/dev/null 2>&1 || true
docker ps --format 'table {{.Names}}\t{{.Status}}'
echo "deployed $IMAGE"
