#!/bin/bash
set -euo pipefail

ARCH="$(uname -m)"
FC_VERSION="v1.10.1"
ASSETS="$(cd "$(dirname "$0")/../.." && pwd)/assets"
CI="https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.10/${ARCH}"
mkdir -p "$ASSETS"
cd "$ASSETS"

dl() {
  [ -f "$2" ] && { echo "have $2"; return; }
  curl -fL --progress-bar -C - "$1" -o "$2.tmp"
  mv "$2.tmp" "$2"
}

echo "==> Firecracker $FC_VERSION ($ARCH)"
if [ ! -x firecracker ]; then
  dl "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-${ARCH}.tgz" fc.tgz
  tar -xzf fc.tgz
  cp "release-${FC_VERSION}-${ARCH}/firecracker-${FC_VERSION}-${ARCH}" firecracker
  chmod +x firecracker
  rm -rf fc.tgz "release-${FC_VERSION}-${ARCH}"
fi
./firecracker --version

echo "==> guest kernel"
dl "${CI}/vmlinux-6.1.102" vmlinux

echo "==> base rootfs"
dl "${CI}/ubuntu-22.04.ext4" rootfs.base.ext4

ls -lh firecracker vmlinux rootfs.base.ext4
