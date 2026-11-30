#!/bin/bash
pkill -f "apps/agent/src/index.ts" || true
pkill -f firecracker || true
pkill -f "socat TCP-LISTEN:2" || true
bash "$(dirname "$0")/cleanup-net.sh"
