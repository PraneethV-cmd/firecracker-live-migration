import {
  migration,
  sandbox,
  type Migration,
  type MigrationPhase,
  type PhaseTiming,
  type Sandbox,
  TERMINAL_PHASES,
} from "@ferry/db/schema/ferry";
import { eq, inArray, notInArray } from "drizzle-orm";

import type { Runtime, Worker } from "./context";

export type Fault = "restore";

const aborters = new Map<string, AbortController>();

export function cancelMigration(id: string) {
  const ac = aborters.get(id);
  ac?.abort();
  return ac !== undefined;
}

async function waitHealthy(worker: Worker, sandboxId: string, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    const res = await worker.client.vms.health({ sandboxId }).catch(() => null);
    if (res?.healthy) return true;
    await Bun.sleep(250);
  }
  return false;
}

async function rollback(rt: Runtime, sbx: Sandbox, src: Worker, dst: Worker) {
  if (sbx.pubHost && sbx.pubPort) rt.proxies.get(sbx.id)?.setTarget(sbx.pubHost, sbx.pubPort);
  await src.client.vms.resume({ sandboxId: sbx.id }).catch(() => {});
  await dst.client.vms.fence({ sandboxId: sbx.id }).catch(() => {});
}

export async function runMigration(
  rt: Runtime,
  m: Migration,
  sbx: Sandbox,
  src: Worker,
  dst: Worker,
  fault?: Fault,
) {
  const ac = new AbortController();
  aborters.set(m.id, ac);
  const timings: PhaseTiming[] = [];
  let phase: MigrationPhase = m.phase;
  let phaseStart = Date.now();
  let pauseStart = 0;

  const advance = async (next: MigrationPhase, patch: Partial<Migration> = {}) => {
    timings.push({ phase, ms: Date.now() - phaseStart });
    phase = next;
    phaseStart = Date.now();
    await rt.db
      .update(migration)
      .set({ ...patch, phase, timings })
      .where(eq(migration.id, m.id));
  };
  const ensureLive = () => {
    if (ac.signal.aborted) throw new Error("cancelled by user");
  };

  try {
    if (m.from === m.to) throw new Error("source and destination are the same");
    const reachable = await dst.client.ping().then(
      () => true,
      () => false,
    );
    if (!reachable) throw new Error(`destination ${m.to} unavailable`);
    ensureLive();

    await advance("snapshotting");
    pauseStart = Date.now();
    const snap = await src.client.vms.snapshot({ sandboxId: sbx.id });
    ensureLive();
    if (fault === "restore") throw new Error("injected fault: destination restore failed");

    await advance("transferring", { bytesTotal: snap.bytes });
    const restored = await dst.client.vms.restore(
      { sandboxId: sbx.id, sourceUrl: src.url, cpu: sbx.cpu, memoryMb: sbx.memoryMb },
      { signal: ac.signal },
    );
    ensureLive();

    await advance("resuming", { bytesTransferred: restored.bytes });
    await dst.client.vms.resume({ sandboxId: sbx.id });
    const pauseMs = Date.now() - pauseStart;

    await advance("health", { pauseMs });
    if (!(await waitHealthy(dst, sbx.id))) throw new Error("destination unhealthy");

    await advance("cutover");
    const pub = sbx.guestPort
      ? await dst.client.vms.publish({ sandboxId: sbx.id, guestPort: sbx.guestPort })
      : null;
    if (pub) rt.proxies.get(sbx.id)?.setTarget(pub.host, pub.port);
    await rt.db
      .update(sandbox)
      .set({
        region: m.to,
        hostIp: restored.hostIp,
        state: "running",
        pubHost: pub?.host ?? null,
        pubPort: pub?.port ?? null,
      })
      .where(eq(sandbox.id, sbx.id));

    await advance("fencing");
    await src.client.vms.fence({ sandboxId: sbx.id }).catch(() => {});
    await advance("done", { finishedAt: new Date() });
  } catch (err) {
    const cancelled = ac.signal.aborted;
    if (pauseStart) await rollback(rt, sbx, src, dst);
    await advance(cancelled ? "cancelled" : pauseStart ? "rolled-back" : "failed", {
      error: cancelled ? "cancelled by user" : err instanceof Error ? err.message : String(err),
      finishedAt: new Date(),
    });
  } finally {
    aborters.delete(m.id);
  }
}

export async function recoverInterruptedMigrations(rt: Runtime) {
  const stuck = await rt.db
    .select()
    .from(migration)
    .innerJoin(sandbox, eq(migration.sandboxId, sandbox.id))
    .where(notInArray(migration.phase, [...TERMINAL_PHASES]));

  for (const { migration: m, sandbox: sbx } of stuck) {
    const src = rt.workers.get(m.from);
    const dst = rt.workers.get(m.to);
    if (src && dst && sbx.region === m.from) await rollback(rt, sbx, src, dst);
  }
  if (stuck.length === 0) return;
  await rt.db
    .update(migration)
    .set({
      phase: "failed",
      error: "control plane restarted mid-migration",
      finishedAt: new Date(),
    })
    .where(
      inArray(
        migration.id,
        stuck.map((s) => s.migration.id),
      ),
    );
}
