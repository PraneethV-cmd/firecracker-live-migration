# fc-migrate — Firecracker microVM live migration (regional demo)

Move a **running** Firecracker microVM from one worker/node to another while a
client stays connected. The server process inside the VM keeps its state — same
`boot_id`, same `pid`, continuous `counter` — and the client sees only a short
gap. We drive Firecracker directly (processes, kernel, rootfs, snapshots, TAPs,
netns); no managed snapshot/sandbox API, no container, no restart.

## The idea in one picture

```
        CONTROL PLANE  (/v1 HTTP API + TypeScript SDK)   knows which node holds each VM
                 │
        ┌────────┴────────┐
        ▼                 ▼
   ┌─────────┐       ┌─────────┐        node = worker = region
   │ worker-a│       │ worker-b│        each node runs MANY microVMs
   │  agent  │       │  agent  │        (one FC process + netns each)
   │ VM VM VM│       │ VM VM   │
   └─────────┘       └─────────┘
        ▲  client ──► PROXY (stable address) ──► current VM ; repointed on cutover
```

Migration moves **one** VM; its neighbours keep running.

## Migration state machine (the whole reliability story)

```
precheck → pausing → snapshotting → copying-disk → transferring
   │                                                    │
 (fail here:                                         restoring → health
  source never                                          │
  paused, safe)                                       cutover → resuming → fencing → done
                                                          ▲                  ▲
                          proxy repoints to B ────────────┘                  │
                                        source killed ONLY after B healthy ──┘

any failure after pause & before fencing → RESUME source + delete B  (rolled-back)
```

Invariants: **source is paused only after precheck passes**, **source is fenced
only after the destination is healthy** → never more than one live VM; a failed
move loses nothing. Repeated `POST …/migrations` returns the same migration id.

## Why it proves a real migration

The counter server emits `{boot_id, pid, counter, time}` once a second. Same
kernel restored from a memory snapshot → same `boot_id`; same process → same
`pid`; in-memory counter → continues (38 → 39), never resets. A reboot or
restart would change all three. The demo asserts all three stay continuous.

## Requirements

Firecracker needs **Linux + `/dev/kvm`**. This project runs it locally on an
**Apple Silicon M3+ Mac** via a Lima VM with nested virtualization (the only way
to get real KVM on a Mac). Everything is **arm64**. No cloud, no cost.

- macOS 15+/26 on M3/M4 (nested virt), and `limactl` installed (`brew install lima`).

## Run it

```bash
# on the Mac:
make lima-up            # create the KVM-capable Lima VM
limactl shell fc        # enter it
cd /project

# inside the Lima VM:
make setup              # verify /dev/kvm, fetch pinned FC + kernel + rootfs, bake guest
make local-up           # control-plane + worker-a + worker-b  (needs sudo for netns)
# in a second shell inside the VM:
make demo               # boot on A, stream, migrate to B, print the report
make test               # pure-logic tests (run anywhere)
```

Sample demo output:

```
================ MIGRATION REPORT ================
events before / after : 5 / 5
VM pause time         : 780 ms
longest event gap     : 1240 ms
bytes moved           : 2100.4 MB
boot_id continuous    : YES (8b9f2c1a-…)
pid continuous        : YES (417)
counter monotonic     : YES (5 … 10)

RESULT: REAL MIGRATION - same process moved
==================================================
```

## Control API / SDK

```
POST /v1/sandboxes                         create + boot a Firecracker VM
PUT  /v1/sandboxes/:id/files               write a file into the guest
POST /v1/sandboxes/:id/commands            run a command (background flag)
POST /v1/sandboxes/:id/ports               expose a guest port via the proxy
POST /v1/sandboxes/:id/migrations          start a migration (idempotent)
GET  /v1/sandboxes/:id/migrations/:move    read migration progress
GET  /v1/sandboxes/:id                     inspect VM + current region
```

```ts
const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 2048 });
await sandbox.files.write("/opt/demo/server.py", serverSource);
await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
const { proxyPort } = await sandbox.ports.expose({ guestPort: 8080 });
const migration = await sandbox.migrate({ destination: "worker-b" });
for await (const p of migration.watch()) console.log(p.phase, p.bytesTransferred);
```

## Layout

```
lima/firecracker.yaml     KVM-capable Lima VM (nested virt, arm64)
scripts/                  fetch-assets, build-rootfs (bake guest agent), net cleanup
guest/                    agent.py (control channel) + server.py (counter server)
src/worker-agent/         firecracker.ts (drive FC socket) · net.ts (netns+tap+veth) · disk.ts · agent.ts
src/control-plane/        server.ts (/v1) · migration.ts (state machine) · proxy.ts · state.ts · config.ts
src/sdk/                  TypeScript SDK
demo/demo.ts              automated demonstration + report
test/logic.test.ts        pure-logic tests
```

## Key decisions

- **Netns per VM.** Every guest uses identical `172.16.0.2` → snapshot restore
  needs zero guest netconfig. A per-VM veth exposes each at a unique host address
  (`172.17.<slot>.2`), which the proxy dials. Many VMs coexist per node.
- **Proxy owns continuity.** The client keeps one connection to the proxy; the
  proxy reconnects its upstream to the restored VM after cutover. We don't
  preserve a raw guest TCP connection (not required); we measure the gap.
- **Guest agent over TCP** backs `files.write`/`commands.run` — simpler than
  vsock for a demo, and it survives the snapshot like any guest process.
- **Transfer = file copy** on the shared local fs, byte-counted. Same call site
  becomes `scp`/`rsync` between two hosts (see below).
- **In-memory state, no DB.** It's a demo controller.

## What's scaffolded vs. done

Built and typechecked: full API + SDK, migration state machine with rollback/
idempotency, netns/TAP/veth setup, real Firecracker socket calls, guest agent +
counter server, automated demo + report, Lima config, asset fetch/rootfs bake,
pure-logic tests. The remaining hour is running it end-to-end on the Lima VM and
adding the live failure tests (dest-down, interrupted transfer, A→B→A) — marked
throughout with `ponytail:` comments where a shortcut has a known ceiling.

## From two local workers to two regions

Swap the local file copy in `disk.ts` for authenticated `scp`/`rsync` (or an
object-store staging bucket) over the inter-region link; point the two worker
URLs in `config.ts` at agents on different hosts; give the proxy a stable public
address (anycast IP or a DNS record flipped at cutover) instead of a localhost
port; pin an identical Firecracker binary + kernel + CPU template across regions
(the compatibility precheck already enforces this); add TLS + auth on the agent
API. The state machine, netns-per-VM model, and fencing/rollback are unchanged.
```
