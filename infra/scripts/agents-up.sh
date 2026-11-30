#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/run"

start() {
  AGENT_NAME="$1" AGENT_PORT="$2" AGENT_INDEX="$3" \
    nohup bun "$ROOT/apps/agent/src/index.ts" >"$ROOT/run/$1.log" 2>&1 &
  echo "$1 on :$2 (log: run/$1.log)"
}

start worker-a 7001 0
start worker-b 7002 1
