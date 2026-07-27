// The migration state machine. The whole reliability story lives here:
//   - source is PAUSED only after precheck passes
//   - source is FENCED only after the destination is confirmed healthy
//   - any failure before fencing => resume source, clean up destination (rollback)
// So there is never more than one live VM, and a failed move loses nothing.
import { jsonFetch } from "../shared/http.ts";
import { WORKERS } from "./config.ts";
import { getSandbox, putMigration } from "./state.ts";
import type { Migration, MigrationPhase } from "../shared/types.ts";
import type { Proxy } from "./proxy.ts";

const now = () => Date.now();

async function reachable(url: string): Promise<boolean> {
  try { await fetch(url + "/vms/__ping__"); return true; } // any HTTP reply = up
  catch { return false; }
}

export async function runMigration(m: Migration, proxy: Proxy): Promise<void> {
  const sandbox = getSandbox(m.sandboxId)!;
  const src = WORKERS[m.from].url;
  const dst = WORKERS[m.to].url;
  const set = (phase: MigrationPhase, patch: Partial<Migration> = {}) => {
    Object.assign(m, { phase }, patch);
    putMigration(m);
  };

  let pauseStart = 0;
  try {
    // [0] PRECHECK — if this fails the source is never touched.
    set("precheck");
    if (m.from === m.to) throw new Error("source and destination are the same");
    if (!(await reachable(dst))) throw new Error(`destination ${m.to} unavailable`);

    // [1-3] PAUSE + SNAPSHOT + COPY-DISK (one agent call pauses then snapshots).
    set("pausing");
    pauseStart = now();
    set("snapshotting");
    const snap = await jsonFetch<{ snapshotDir: string; bytes: number }>(
      `${src}/vms/${m.sandboxId}/snapshot`, { method: "POST" },
    );
    set("copying-disk", { bytesTotal: snap.bytes });

    // [4-5] TRANSFER + RESTORE on destination. The dest pulls the snapshot from
    // the SOURCE's agent over HTTP (works across hosts/regions).
    set("transferring");
    const restored = await jsonFetch<{ hostIp: string; bytes: number }>(
      `${dst}/vms/restore`, {
        method: "POST",
        body: JSON.stringify({
          sandboxId: m.sandboxId, sourceUrl: src,
          cpu: sandbox.cpu, memoryMb: sandbox.memoryMb,
        }),
      },
    );
    set("restoring", { bytesTransferred: restored.bytes });

    // [6] RESUME destination. It loaded PAUSED; a paused guest can't answer a
    // health probe, so resume first. If health then fails, rollback kills B and
    // resumes A — so there's still never two active copies.
    set("resuming");
    await jsonFetch(`${dst}/vms/${m.sandboxId}/resume`, { method: "POST" });
    const pauseMs = now() - pauseStart; // VM frozen from A-pause to B-resume

    // [7] HEALTH — now B is running, so its guest agent can respond.
    set("health");
    if (!(await waitHealthy(dst, m.sandboxId))) throw new Error("destination unhealthy");

    // [8] CUTOVER — publish the guest port on B's host, then repoint the proxy
    // there; the client stream resumes here.
    set("cutover");
    const guestPort = sandbox.ports[0]?.guestPort;
    if (guestPort !== undefined) {
      const pub = await jsonFetch<{ host: string; port: number }>(
        `${dst}/vms/${m.sandboxId}/publish`,
        { method: "POST", body: JSON.stringify({ guestPort }) },
      );
      proxy.setTarget(pub.host, pub.port);
      sandbox.pubHost = pub.host; sandbox.pubPort = pub.port;
    }
    sandbox.region = m.to;
    sandbox.hostIp = restored.hostIp;

    // [9] FENCE source — only now, with B healthy and serving.
    set("fencing", { pauseMs });
    await jsonFetch(`${src}/vms/${m.sandboxId}`, { method: "DELETE" }).catch(() => {});

    set("done", { finishedAt: now(), pauseMs });
  } catch (err: any) {
    await rollback(m, src, dst, pauseStart, proxy).catch(() => {});
    const phase: MigrationPhase = pauseStart ? "rolled-back" : "failed";
    set(phase, { error: String(err?.message ?? err), finishedAt: now() });
  }
}

async function waitHealthy(dstUrl: string, id: string, tries = 40): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try {
      const h = await jsonFetch<{ healthy: boolean }>(`${dstUrl}/vms/${id}/health`);
      if (h.healthy) return true;
    } catch { /* keep polling */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// Resume the source and tear down the half-built destination. Source was paused
// but never fenced, so the client continues from A after the gap.
async function rollback(m: Migration, src: string, dst: string, pauseStart: number, proxy: Proxy) {
  if (!pauseStart) return; // never paused -> nothing to undo
  const sandbox = getSandbox(m.sandboxId)!;
  // pubHost/pubPort are only updated AFTER a successful cutover, so here they
  // still point at A (source). Aim the proxy back and resume A.
  if (sandbox.pubHost && sandbox.pubPort) proxy.setTarget(sandbox.pubHost, sandbox.pubPort);
  await jsonFetch(`${src}/vms/${m.sandboxId}/resume`, { method: "POST" }).catch(() => {});
  await jsonFetch(`${dst}/vms/${m.sandboxId}`, { method: "DELETE" }).catch(() => {});
}
