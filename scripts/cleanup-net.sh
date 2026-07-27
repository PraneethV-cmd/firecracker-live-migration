#!/bin/bash
# Remove any per-VM netns / veths left behind by a crashed run.
set -u
for ns in $(ip netns list 2>/dev/null | awk '/^fcns/{print $1}'); do
  ip netns del "$ns" 2>/dev/null || true
done
for l in $(ip -o link show 2>/dev/null | awk -F': ' '/ fch[0-9]/{print $2}' | cut -d@ -f1); do
  ip link del "$l" 2>/dev/null || true
done
echo "net cleanup done"
