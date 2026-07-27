#!/bin/bash
# Fetch PINNED, arch-matched Firecracker binary + guest kernel + base rootfs.
# Pinning matters: snapshot restore requires the SAME Firecracker version and a
# compatible kernel on both workers (see docs/snapshotting/versioning.md).
set -euo pipefail

ARCH="$(uname -m)"                    # aarch64 inside the Lima VM
FC_VERSION="v1.10.1"                  # ponytail: bump together with a re-test of snapshot compat
ASSETS="$(dirname "$0")/../assets"
mkdir -p "$ASSETS"
cd "$ASSETS"

# Resumable download with a progress bar; writes to .tmp then renames so an
# interrupted transfer never leaves a corrupt file the next run would skip.
dl() { # dl <url> <dest>
  [ -f "$2" ] && { echo "have $2"; return; }
  curl -fL --progress-bar -C - "$1" -o "$2.tmp"
  mv "$2.tmp" "$2"
}

echo "==> Firecracker $FC_VERSION ($ARCH)"
if [ ! -x firecracker ]; then
  url="https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-${ARCH}.tgz"
  dl "$url" fc.tgz
  tar -xzf fc.tgz
  cp "release-${FC_VERSION}-${ARCH}/firecracker-${FC_VERSION}-${ARCH}" firecracker
  chmod +x firecracker
  rm -rf fc.tgz "release-${FC_VERSION}-${ARCH}"
fi
./firecracker --version

# Kernel + rootfs come from Firecracker's public CI artifact bucket.
# ponytail: exact object keys drift between FC releases — if a 404 appears,
# list the bucket for your arch and update these two keys. That's the only knob.
CI="https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.10/${ARCH}"

echo "==> guest kernel"
dl "${CI}/vmlinux-6.1.102" vmlinux

echo "==> base rootfs (ext4, ~250MB)"
dl "${CI}/ubuntu-22.04.ext4" rootfs.base.ext4

echo "==> done. assets:"
ls -lh firecracker vmlinux rootfs.base.ext4
