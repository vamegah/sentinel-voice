#!/bin/bash
# Offline test of server-deploy.sh (run in a throwaway container, never on the server; same approach as
# CrisisLine's test-rollback.sh):
#   docker run --rm -v "$PWD/deploy/aws:/t:ro" bash:5 bash /t/test-rollback.sh
# Fakes `docker`, `aws`, `mountpoint`, `systemctl` and `sleep`. The service "becomes ready" only when the env file
# it started with has no BAD=1 line. Scenarios:
#   1. rollback: the running version has good settings; the new deploy brings a bad setting. Expected: the old
#      settings are restored, the previous image runs again, the script exits 1.
#   2. success: good settings. Expected: exit 0, the new image recorded, both database URLs built, no value printed.
#   3. missing password: the deploy stops before anything starts and the running settings are untouched.
set -euo pipefail
STUBS=$(mktemp -d)
LOG=$STUBS/calls.log
export LOG
ETC=/etc/sentinelvoice
PW_OWNER=fakeownerpassword0001
PW_APP=fakeapppassword0002

cat > "$STUBS/mountpoint" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$STUBS/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$STUBS/systemctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$STUBS/aws" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *get-login-password*) echo fake-password ;;
  *get-parameters-by-path*)
    case "\$SCENARIO" in
      nopassword) printf '/sentinelvoice/app/SENTINEL_DEMO_EMPLOYEE_ID\t4821\n' ;;
      bad) printf '/sentinelvoice/app/POSTGRES_PASSWORD\t$PW_OWNER\n/sentinelvoice/app/SENTINEL_APP_DB_PASSWORD\t$PW_APP\n/sentinelvoice/app/BAD\t1\n' ;;
      *) printf '/sentinelvoice/app/POSTGRES_PASSWORD\t$PW_OWNER\n/sentinelvoice/app/SENTINEL_APP_DB_PASSWORD\t$PW_APP\n' ;;
    esac ;;
esac
EOF
cat > "$STUBS/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$LOG"
case "$1" in
  login) cat > /dev/null ;; # the real one reads the password from stdin
  ps) printf 'sentinelvoice-postgres\nsentinelvoice-caddy\n' ;;
  inspect) echo healthy ;;
  run)
    envfile=""; prev=""; name=""
    for a in "$@"; do
      [ "$prev" = --env-file ] && envfile=$a
      [ "$prev" = --name ] && name=$a
      prev=$a
    done
    case "$*" in *"--entrypoint cat"*) echo "# fake Caddyfile" ;; esac
    # Remember which settings the service container started with.
    if [ "$name" = sentinelvoice-app ] && [ -n "$envfile" ]; then cp "$envfile" /tmp/app-started-with.env; fi
    ;;
  exec)
    case "$*" in
      *psql*) cat > /dev/null ;;
      *"node -e"*) if grep -qx 'BAD=1' /tmp/app-started-with.env; then exit 1; fi ;;
    esac
    ;;
  logs) echo "fake log line" ;;
esac
exit 0
EOF
chmod +x "$STUBS"/*
export PATH="$STUBS:$PATH"
mkdir -p /etc/systemd/system
fail() { echo "FAIL: $1"; exit 1; }

running_version() {
  rm -rf "$ETC"; mkdir -p "$ETC"
  printf 'VOICE_HOST=voice.test\nGOOD=1\n' > "$ETC/app.env"
  echo "registry.example/sentinelvoice:old" > "$ETC/current-image"
}
deploy() {
  set +e
  SCENARIO="$1" bash /t/server-deploy.sh registry.example/sentinelvoice:new voice.test admin.test sentinelvoice us-east-1 > "$STUBS/out.txt" 2>&1
  code=$?
  set -e
  cat "$STUBS/out.txt"
}

echo "== 1. rollback"
running_version
deploy bad
[ "$code" -eq 1 ] || fail "expected exit 1, got $code"
grep -q 'restored the previous settings' "$STUBS/out.txt" || fail "settings were not restored"
grep -q 'rollback ready' "$STUBS/out.txt" || fail "rollback did not become ready"
grep -qx 'BAD=1' "$ETC/app.env" && fail "bad settings still active"
grep -qx 'BAD=1' "$ETC/app.env.failed" || fail "failed settings not kept for inspection"
grep -q 'sentinelvoice:old' "$ETC/current-image" || fail "current image changed"
grep -q 'docker run -d --name sentinelvoice-app .*sentinelvoice:old' "$LOG" || fail "previous image not started again"

echo "== 2. success"
running_version
: > "$LOG"
deploy good
[ "$code" -eq 0 ] || fail "expected exit 0, got $code"
grep -q 'sentinelvoice:new' "$ETC/current-image" || fail "new image not recorded"
grep -qx "DATABASE_URL=postgresql://sentinel_app:$PW_APP@postgres:5432/sentinelvoice" "$ETC/app.env" || fail "service database URL not built"
grep -qx "SENTINEL_OWNER_DATABASE_URL=postgresql://sentinel_owner:$PW_OWNER@postgres:5432/sentinelvoice" "$ETC/app.env" || fail "owner database URL not built"
grep -qx "SENTINEL_PUBLIC_BASE_URL=https://voice.test" "$ETC/app.env" || fail "public URL not set"
grep -q "$PW_OWNER\|$PW_APP" "$STUBS/out.txt" && fail "a password was printed"
grep -q "$PW_OWNER\|$PW_APP" "$LOG" && fail "a password was passed on a docker command line"
grep -q 'docker run -d --name sentinelvoice-app --restart unless-stopped --network container:sentinelvoice-caddy' "$LOG" || fail "service not in Caddy's namespace"
grep -q 'docker run -d --name sentinelvoice-tickets --restart unless-stopped --network container:sentinelvoice-caddy' "$LOG" || fail "ticket receiver not in Caddy's namespace"
grep -q 'seed-demo-tenant.js' "$LOG" || fail "migrations and seed did not run"
[ "$(stat -c %a "$ETC/app.env")" = 600 ] || fail "env file is not root-only"

echo "== 3. missing password"
running_version
: > "$LOG"
deploy nopassword
[ "$code" -eq 1 ] || fail "expected exit 1, got $code"
grep -q 'SV-DEPLOY-005' "$STUBS/out.txt" || fail "missing password not reported"
grep -qx 'GOOD=1' "$ETC/app.env" || fail "running settings changed"
grep -q 'docker run -d' "$LOG" && fail "a container was started"
echo "PASS: rollback, success and missing-password cases"
