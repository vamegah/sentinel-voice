#!/usr/bin/env bash
# First boot of the Lightsail instance only (decision 0023 G). Started by the instance user data from
# infra/hosting/, which downloads this file from the repository at a pinned commit:
#   bash bootstrap.sh <40-character commit SHA>
# Installs Docker, turns on unattended security updates, formats (first time only) and mounts the separate data
# disk at /srv/sentinel-data, and clones the repository at that commit. It starts nothing: the owner copies the env
# file to the instance and runs deploy/aws/deploy.sh. Holds no secrets. Log: /var/log/sentinelvoice-bootstrap.log
set -euo pipefail
exec >>/var/log/sentinelvoice-bootstrap.log 2>&1
COMMIT="${1:?usage: bootstrap.sh <commit sha>}"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "SV-BOOT-001 commit must be a full 40-character SHA"; exit 2; }
REPO="https://github.com/vamegah/sentinel-voice.git"
echo "bootstrap start $(date -u +%FT%TZ) at $COMMIT"

export DEBIAN_FRONTEND=noninteractive
# On first boot cloud-init and the daily apt jobs can hold the package lock; wait for cloud-init, let apt wait for
# the lock, and retry the index update.
cloud-init status --wait >/dev/null 2>&1 || true
APT=(apt-get -q -o DPkg::Lock::Timeout=600)
for attempt in 1 2 3 4 5; do "${APT[@]}" update && break; echo "apt-get update failed (attempt $attempt)"; sleep 20; done
"${APT[@]}" install -y docker.io docker-compose-v2 git unattended-upgrades
systemctl enable --now docker
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' >/etc/apt/apt.conf.d/20auto-upgrades

# The data disk is the attached disk that is not the root disk. The attachment can complete after first boot.
ROOT_DISK="/dev/$(lsblk -no PKNAME "$(findmnt -no SOURCE /)")"
DATA_DISK=""
for _ in $(seq 1 120); do
  DATA_DISK="$(lsblk -dpno NAME,TYPE | awk '$2 == "disk" { print $1 }' | grep -vx "$ROOT_DISK" | head -n 1 || true)"
  [[ -n "$DATA_DISK" ]] && break
  sleep 5
done
[[ -n "$DATA_DISK" ]] || { echo "SV-BOOT-002 no data disk attached after 10 minutes"; exit 1; }
if ! blkid "$DATA_DISK" >/dev/null 2>&1; then
  mkfs.ext4 -q -L sentineldata "$DATA_DISK"
fi
mkdir -p /srv/sentinel-data
grep -q '^LABEL=sentineldata ' /etc/fstab || echo 'LABEL=sentineldata /srv/sentinel-data ext4 defaults,nofail 0 2' >>/etc/fstab
mount -a
mkdir -p /srv/sentinel-data/pgdata

install -d -m 700 /opt/sentinelvoice
[[ -d /opt/sentinelvoice/app/.git ]] || git clone --quiet "$REPO" /opt/sentinelvoice/app
git -C /opt/sentinelvoice/app fetch --quiet origin
git -C /opt/sentinelvoice/app checkout --quiet --detach "$COMMIT"
echo "bootstrap done $(date -u +%FT%TZ) at $COMMIT"
