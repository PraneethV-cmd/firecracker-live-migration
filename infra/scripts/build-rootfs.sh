#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ASSETS="$ROOT/assets"
SRC="$ASSETS/rootfs.base.ext4"
OUT="$ASSETS/rootfs.ext4"
MNT="$(mktemp -d)"

[ -f "$SRC" ] || { echo "run fetch-assets.sh first"; exit 1; }
cp "$SRC" "$OUT"

sudo mount -o loop "$OUT" "$MNT"
trap 'sudo umount "$MNT"; rmdir "$MNT"' EXIT

sudo mkdir -p "$MNT/opt/guest"
sudo cp "$ROOT/infra/guest/agent.py" "$ROOT/infra/guest/server.py" "$MNT/opt/guest/"

sudo tee "$MNT/etc/systemd/system/ferry-guest.service" >/dev/null <<'UNIT'
[Unit]
Description=Ferry guest agent
After=network.target
[Service]
ExecStartPre=/sbin/ip addr add 172.16.0.2/30 dev eth0
ExecStartPre=/sbin/ip link set eth0 up
ExecStartPre=-/sbin/ip route add default via 172.16.0.1
ExecStart=/usr/bin/python3 /opt/guest/agent.py
Restart=always
[Install]
WantedBy=multi-user.target
UNIT

sudo ln -sf /etc/systemd/system/ferry-guest.service \
  "$MNT/etc/systemd/system/multi-user.target.wants/ferry-guest.service"

echo "==> rootfs baked: $OUT"
