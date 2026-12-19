#!/usr/bin/env bash
# Prepare a fresh Ubuntu 24.04 server for the stack. Safe to run any number of times.
#
#   sudo bash deploy/bootstrap.sh
#
# Installs Docker Engine + compose plugin (Docker's apt repository), adds a 2 GB swap
# file, enables unattended security upgrades, opens only 22/80/443 in ufw and sets up a
# daily backup of MongoDB and the bridge data into <APP_DIR>/backups (last 7 kept).
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/rc-bridge}
SWAP_FILE=/swapfile
BACKUP_BIN=/usr/local/sbin/rc-bridge-backup

log() { echo "[bootstrap] $*"; }

[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo bash $0" >&2; exit 1; }
# The login user who should own the app folder and run docker.
APP_USER=${SUDO_USER:-root}

export DEBIAN_FRONTEND=noninteractive
# A brand new VM is often still running its own apt jobs: wait for the lock.
apt_get() { apt-get -o DPkg::Lock::Timeout=600 "$@"; }
if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >/dev/null 2>&1 || true; fi

log "Installing base packages"
apt_get update -q
apt_get install -y -q ca-certificates curl git cron ufw unattended-upgrades

log "Installing Docker Engine and the compose plugin"
install -m 0755 -d /etc/apt/keyrings
if [ ! -s /etc/apt/keyrings/docker.asc ]; then
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc.part
  mv /etc/apt/keyrings/docker.asc.part /etc/apt/keyrings/docker.asc
fi
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck disable=SC1091
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list
apt_get update -q
apt_get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker cron
if [ "$APP_USER" != root ]; then usermod -aG docker "$APP_USER"; fi

if swapon --show=NAME --noheadings | grep -qx "$SWAP_FILE"; then
  log "Swap already active"
else
  log "Creating 2 GB swap file"
  if [ ! -f "$SWAP_FILE" ]; then
    fallocate -l 2G "$SWAP_FILE"
  fi
  chmod 600 "$SWAP_FILE"
  blkid -p "$SWAP_FILE" 2>/dev/null | grep -q 'TYPE="swap"' || mkswap "$SWAP_FILE" >/dev/null
  swapon "$SWAP_FILE"
fi
grep -q "^$SWAP_FILE " /etc/fstab || echo "$SWAP_FILE none swap sw 0 0" >> /etc/fstab

log "Enabling unattended security upgrades"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
systemctl enable --now unattended-upgrades

log "Configuring the firewall (22, 80, 443)"
# Note: ports published by Docker bypass ufw. In this stack only Caddy publishes publicly;
# Rocket.Chat and the bridge are bound to 127.0.0.1.
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443 >/dev/null
ufw --force enable >/dev/null

log "Installing the daily backup"
mkdir -p "$APP_DIR/backups"
if [ "$APP_USER" != root ]; then chown "$APP_USER:" "$APP_DIR" "$APP_DIR/backups"; fi
chmod 700 "$APP_DIR/backups"

cat > "$BACKUP_BIN" <<'EOF'
#!/usr/bin/env bash
# Written by deploy/bootstrap.sh. Backs up the rocketchat database and the bridge data
# volume. The bridge is stopped for a few seconds so its SQLite file is consistent.
set -euo pipefail
APP_DIR=@APP_DIR@
KEEP=7
cd "$APP_DIR"
umask 077
exec 9>/run/lock/rc-bridge-backup.lock
flock -n 9 || { echo "another backup is running" >&2; exit 1; }

stamp=$(date +%Y%m%d-%H%M%S)
out="$APP_DIR/backups"
mongo=$(docker compose ps -q mongodb)
bridge=$(docker compose ps -a -q bridge)
[ -n "$mongo" ] && [ -n "$bridge" ] || { echo "stack is not running" >&2; exit 1; }

restart=""
cleanup() {
  [ -z "$restart" ] || docker start "$bridge" >/dev/null
  rm -f "$out"/*.part
}
trap cleanup EXIT

docker exec "$mongo" mongodump --db=rocketchat --archive --gzip --quiet > "$out/mongo-$stamp.archive.gz.part"
mv "$out/mongo-$stamp.archive.gz.part" "$out/mongo-$stamp.archive.gz"

if [ "$(docker inspect -f '{{.State.Running}}' "$bridge")" = true ]; then
  restart=yes
  docker stop "$bridge" >/dev/null
fi
docker cp "$bridge:/app/data" - | gzip > "$out/bridge-data-$stamp.tar.gz.part"
mv "$out/bridge-data-$stamp.tar.gz.part" "$out/bridge-data-$stamp.tar.gz"
if [ -n "$restart" ]; then
  docker start "$bridge" >/dev/null
  restart=""
fi

# Keep the newest $KEEP of each kind (the timestamp in the name sorts by age).
for pattern in 'mongo-*.archive.gz' 'bridge-data-*.tar.gz'; do
  find "$out" -maxdepth 1 -name "$pattern" | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -f --
done
chown --reference="$APP_DIR" "$out"/*.gz
echo "$(date -Is) backup $stamp done"
EOF
sed -i "s|@APP_DIR@|$APP_DIR|" "$BACKUP_BIN"
chmod 755 "$BACKUP_BIN"

# 20:00 UTC = 03:00 in Vietnam (assumes the server clock is UTC, the default on most cloud images).
cat > /etc/cron.d/rc-bridge-backup <<EOF
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 20 * * * root $BACKUP_BIN >> /var/log/rc-bridge-backup.log 2>&1
EOF
chmod 644 /etc/cron.d/rc-bridge-backup

log "Done. $(docker --version); $(docker compose version)"
[ "$APP_USER" = root ] || log "Log in again so '$APP_USER' can use docker without sudo."
