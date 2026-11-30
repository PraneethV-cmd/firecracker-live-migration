# Ferry

**Move a running virtual machine to another host without stopping it.**

Ferry live-migrates [Firecracker](https://firecracker-microvm.github.io/) microVMs between worker hosts. The process inside the VM keeps running: same memory, same PID, same open state. A connected client sees a pause of under a second and never has to reconnect.

---

## What happens during a migration

```
 client ──► proxy (stable port) ──► VM on worker-a
                                     │  1. pause + snapshot memory and disk
                                     │  2. worker-b pulls the snapshot
                                     ▼  3. worker-b restores and resumes it
 client ──► proxy (same port)   ──► VM on worker-b
                                     4. proxy switches over, worker-a is shut down
```

If anything fails before step 4, the original VM is resumed and nothing is lost. Postgres guarantees at most one migration per VM at a time.

---

## Stack

| Layer      | Tech                               |
| ---------- | ---------------------------------- |
| Runtime    | Bun                                |
| API        | Hono + oRPC (end-to-end types)     |
| Auth       | Better-Auth                        |
| Database   | PostgreSQL + Drizzle               |
| Dashboard  | SvelteKit (Svelte 5) + Tailwind    |
| Monorepo   | Turborepo                          |
| Lint       | Oxlint + Oxfmt                     |
| Deploy     | Docker Compose                     |

---

## Quick start

Firecracker needs Linux with `/dev/kvm`. On an Apple Silicon Mac (M3 or newer), Ferry runs inside a Lima VM.

**1. Create the Linux VM** (on your Mac, needs `brew install lima`)

```bash
bun run vm:up
limactl shell ferry
cd /ferry
```

**2. Install and download Firecracker assets** (inside the VM)

```bash
bun install
bun run setup
```

**3. Configure** by copying the values below into `.env` files:

```bash
# apps/server/.env
BETTER_AUTH_SECRET=<32+ random chars>
BETTER_AUTH_URL=http://localhost:3000
CORS_ORIGIN=http://localhost:5173
DATABASE_URL=postgresql://postgres:password@localhost:5432/ferry
AGENT_TOKEN=<32+ random chars>
ENABLE_FAULT_INJECTION=true

# apps/agent/.env
AGENT_TOKEN=<same token as above>

# apps/web/.env
PUBLIC_SERVER_URL=http://localhost:3000
```

Tip: `openssl rand -hex 24` makes a good secret.

**4. Run it**

```bash
bun run db:start     # Postgres in Docker
bun run agents:up    # two worker agents (needs sudo)
bun run dev          # API on :3000, dashboard on :5173
```

Open http://localhost:5173, sign up, and click **Provision VM**, then **Migrate**.

**5. Or run the scripted demo**

```bash
bun run demo
```

It ends with a report like this:

```
VM pause time         : 780 ms
boot_id continuous    : YES
pid continuous        : YES (417)
counter progressed    : YES (5 … 14)

RESULT: REAL MIGRATION - same process moved
```

---

## Project layout

```
apps/
  server/          control plane: HTTP, auth, oRPC handler, boot sequence
  agent/           worker agent: drives Firecracker, netns, snapshots
  web/             SvelteKit dashboard
packages/
  api/             oRPC routers, migration state machine, TCP proxy
  agent-contract/  typed contract between server and agents
  auth/            Better-Auth setup
  db/              Drizzle schema + SQL migrations
  config/          shared tsconfig
e2e/               demo script + live reliability tests
infra/
  guest/           programs baked into the VM image
  scripts/         asset download, rootfs build, agent start/stop
  lima/            Lima VM definition
```

---

## Scripts

| Command               | What it does                                 |
| --------------------- | -------------------------------------------- |
| `bun run dev`         | Start API + dashboard with hot reload        |
| `bun run agents:up`   | Start worker-a and worker-b                  |
| `bun run agents:down` | Stop agents, VMs, and clean up networking    |
| `bun run demo`        | Scripted migration with a report             |
| `bun run test`        | Unit + database tests (no KVM needed)        |
| `bun run test:live`   | Failure tests against running agents         |
| `bun run check`       | Lint + format check                          |
| `bun run check-types` | Type-check every package                     |
| `bun run db:generate` | Create a SQL migration after schema changes  |
| `bun run docker:up`   | Run Postgres + server + dashboard in Docker  |

---

## Configuration

**Server** (`apps/server/.env`)

| Variable                 | Default                                   | Purpose                              |
| ------------------------ | ----------------------------------------- | ------------------------------------ |
| `DATABASE_URL`           | (required)                                | Postgres connection                  |
| `BETTER_AUTH_SECRET`     | (required)                                | Session signing key                  |
| `BETTER_AUTH_URL`        | (required)                                | Public URL of the server             |
| `CORS_ORIGIN`            | (required)                                | Dashboard URL                        |
| `AGENT_TOKEN`            | (required)                                | Shared secret for worker agents      |
| `WORKERS`                | `worker-a=http://127.0.0.1:7001,worker-b=…` | Name and URL of each worker        |
| `PROXY_PORT_BASE`        | `9100`                                    | First client-facing proxy port       |
| `ENABLE_FAULT_INJECTION` | `false`                                   | Allows the "demo failure" button     |

**Agent** (`apps/agent/.env`)

| Variable            | Default     | Purpose                                         |
| ------------------- | ----------- | ----------------------------------------------- |
| `AGENT_TOKEN`       | (required)  | Must match the server                           |
| `AGENT_NAME`        | `worker-a`  | Name used in `WORKERS`                          |
| `AGENT_PORT`        | `7001`      | HTTP port                                       |
| `AGENT_INDEX`       | `0`         | Keeps names and subnets apart on a shared host  |
| `AGENT_PUBLIC_HOST` | `127.0.0.1` | Address the server uses to reach published VMs  |

All env files are validated at startup by [varlock](https://varlock.dev) using each app's `.env.schema`.

---

## API

The dashboard, the demo, and any client use the same typed oRPC router (`packages/api`). Every call needs a signed-in user. Clients without cookies can send `Authorization: Bearer <token>`.

| Procedure              | Does                                           |
| ---------------------- | ---------------------------------------------- |
| `regions`              | Lists workers and whether they're online       |
| `sandboxes.create`     | Boots a VM on a worker                         |
| `sandboxes.exec`       | Runs a command in the VM                       |
| `sandboxes.writeFile`  | Writes a file in the VM                        |
| `sandboxes.expose`     | Puts a VM port behind a stable proxy port      |
| `sandboxes.events`     | Live stream of the VM's output                 |
| `sandboxes.pause` / `resume` / `reset` | VM lifecycle                   |
| `migrations.start`     | Starts a migration (repeat calls return the same one) |
| `migrations.watch`     | Live stream of migration progress              |
| `migrations.cancel`    | Cancels and rolls back                         |
| `migrations.list`      | History with per-phase timings                 |

Interactive docs: http://localhost:3000/api-reference

```ts
const sandbox = await api.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });
const started = await api.migrations.start({ sandboxId: sandbox.id, destination: "worker-b" });
for await (const m of await api.migrations.watch({ id: started.id })) console.log(m.phase);
```

---

## Testing

- **`bun run test`** runs anywhere with Postgres (`bun run db:start`). It covers the migration state machine against a real database with fake agents: success, unreachable destination, rollback, and the one-active-migration rule.
- **`bun run test:live`** runs on the KVM host with agents up. It covers A→B, B→A under load, a destination killed mid-transfer, and an offline destination. Run `bun run agents:up` again afterwards, because it kills worker-b.

---

## Running across real hosts

1. Run one agent per host with the same `AGENT_TOKEN`, Firecracker version, and kernel.
2. Set `AGENT_PUBLIC_HOST` on each to an address the server can reach.
3. List them in the server's `WORKERS`.
4. Put the server's proxy ports behind a stable public address.

The snapshot travels agent-to-agent over HTTP, so nothing else changes.
