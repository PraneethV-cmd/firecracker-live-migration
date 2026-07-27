# Interview cheat sheet

## Say this (the whole thing in 3 sentences)
I move a **running** Firecracker microVM from node A to node B. I pause it,
snapshot its memory + disk, copy that to B, restore it there, then switch a
proxy over so the client keeps its connection. The same process continues —
proven because the counter, PID, and boot_id never reset.

## The 4 pieces
1. **Control plane** — the brain: takes commands, runs the migration.
2. **Worker agents** (2 = two nodes) — the hands: actually run Firecracker.
3. **Proxy** — the client's fixed address; points at whichever VM is live.
4. **The VM** — runs a counter server that proves it really moved.

## The numbers
2 nodes · 1 VM migrated (design holds many/node) · 512 MB guest ·
~1.6 s VM pause · ~2.9 s client gap · ~850 MB moved · boot_id/pid/counter continuous.

## Firecracker gives vs. what I built
- Firecracker gives: **snapshot** + **restore**. Nothing else.
- I built: copy files, match networking, health-check, cutover, fence, rollback.

## Migration order (only if asked)
precheck → pause A → snapshot → copy to B → restore B (paused) → resume B →
health-check B → switch proxy → kill A.
Invariant: **A is killed only after B is healthy** → never two live VMs; if B
fails, resume A (rollback).

## VM pause (1.6s) vs client gap (2.9s) — if asked
Pause = guest frozen (snapshot+copy+restore). Client gap = pause + proxy
reconnect + up to 1 s for the counter's next tick. I measure both; I don't
claim zero downtime.

## Backup only (pull out if asked)
- Networking: one network namespace per VM, so every guest can use the same IP
  (172.16.0.2) → clean restore. A veth + NAT exposes each at a unique host IP.
- Firecracker API (HTTP over a unix socket): PUT /boot-source, /drives,
  /machine-config, /network-interfaces, PUT /actions (InstanceStart),
  PATCH /vm (Paused/Resumed), PUT /snapshot/create, PUT /snapshot/load.
- Bugs I fixed: FC --id rejects '_'; FC needs Content-Length (no chunked);
  wait for guest boot before writing files; per-worker netns names; resume
  before health-check; proxy must drop the SIGKILL'd upstream; threaded server
  so accept() is ready after restore.

## Run it
Inside the Lima VM, from the repo root:
  sudo -E node --import tsx src/control-plane/server.ts   # shell 1
  node --import tsx demo/demo.ts                           # shell 2
