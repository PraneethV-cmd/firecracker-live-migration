#!/bin/bash
# Bake the guest agent + counter server into the base rootfs and make them start
# on boot. We inject by mounting the ext4 image on the host BEFORE any VM boots
# (no vsock / no runtime file push needed for the baseline). The control-plane's
# files.write/commands.run then talk to the guest agent over the VM network.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ASSETS="$ROOT/assets"
SRC="$ASSETS/rootfs.base.ext4"
OUT="$ASSETS/rootfs.ext4"          # the per-VM template we clone from
MNT="$(mktemp -d)"

[ -f "$SRC" ] || { echo "run fetch-assets.sh first"; exit 1; }
cp "$SRC" "$OUT"

sudo mount -o loop "$OUT" "$MNT"
trap 'sudo umount "$MNT"; rmdir "$MNT"' EXIT

sudo mkdir -p "$MNT/opt/guest"
sudo cp "$ROOT/guest/agent.py" "$ROOT/guest/server.py" "$MNT/opt/guest/"

# Static guest network (matches net.ts: guest 172.16.0.2/30, gw 172.16.0.1) +
# start the guest agent. Identical in every VM so restore needs no netconfig.
sudo tee "$MNT/etc/systemd/system/fc-guest.service" >/dev/null <<'UNIT'
[Unit]
Description=Firecracker demo guest agent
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

sudo ln -sf /etc/systemd/system/fc-guest.service \
  "$MNT/etc/systemd/system/multi-user.target.wants/fc-guest.service"

echo "==> rootfs baked: $OUT"
