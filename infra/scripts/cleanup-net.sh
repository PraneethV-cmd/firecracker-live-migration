#!/bin/bash
set -u
for ns in $(ip netns list 2>/dev/null | awk '/^fcns/{print $1}'); do
  ip netns del "$ns" 2>/dev/null || true
done
for link in $(ip -o link show 2>/dev/null | awk -F': ' '/ fch[0-9]/{print $2}' | cut -d@ -f1); do
  ip link del "$link" 2>/dev/null || true
done
echo "net cleanup done"
