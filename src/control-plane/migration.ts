// The migration state machine. Reliability core: source is fenced only after the
// destination is healthy, and any failure before fencing rolls back to the source
// — so there's never more than one live VM and a failed move loses nothing.
import { jsonFetch } from "../shared/http.ts";
import { WORKERS } from "./config.ts";
import { getSandbox, putMigration } from "./state.ts";
import type { Migration, MigrationPhase } from "../shared/types.ts";
import type { Proxy } from "./proxy.ts";

const now = () => Date.now();

// In-flight migrations we can abort. Cancel is a one-shot signal (a POST), not a
// stream — so it's an AbortController per migration, not a socket.
const aborters = new Map<string, AbortController>();
export function cancelMigration(id: string): boolean {
  const ac = aborters.get(id);
  if (!ac) return false;
  ac.abort();
  return true;
}

async function reachable(url: string): Promise<boolean> {
  try { await fetch(url + "/vms/__ping__"); return true; } // any HTTP reply = up
  catch { return false; }
}

export async function runMigration(m: Migration, proxy: Proxy, fault?: string): Promise<void> {
  const sandbox = getSandbox(m.sandboxId)!;
  const src = WORKERS[m.from].url;
  const dst = WORKERS[m.to].url;
  let phaseStart = now();
  const set = (phase: MigrationPhase, patch: Partial<Migration> = {}) => {
    // Record how long the phase we're LEAVING took — the per-phase breakdown
    // the dashboard shows (e.g. "transfer dominates the pause").
    if (phase !== m.phase) {
      m.timings.push({ phase: m.phase, ms: now() - phaseStart });
      phaseStart = now();
    }
    Object.assign(m, { phase }, patch);
    putMigration(m);
  };

  const ac = new AbortController();
  aborters.set(m.id, ac);
  const ensureLive = () => { if (ac.signal.aborted) throw new Error("cancelled by user"); };

  let pauseStart = 0;
  try {
    // [0] PRECHECK — if this fails the source is never touched.
    set("precheck");
    if (m.from === m.to) throw new Error("source and destination are the same");
    if (!(await reachable(dst))) throw new Error(`destination ${m.to} unavailable`);
    ensureLive();

    // [1-3] PAUSE + SNAPSHOT + COPY-DISK (one agent call pauses then snapshots).
    set("pausing");
    pauseStart = now();
    set("snapshotting");
    const snap = await jsonFetch<{ bytes: number }>(
      `${src}/vms/${m.sandboxId}/snapshot`, { method: "POST" },
    );
    set("copying-disk", { bytesTotal: snap.bytes });
    ensureLive();

    // Fault injection for the live rollback demo: the source is now paused +
    // snapshotted, so throwing here exercises the REAL rollback path (resume A,
    // clean up B). Not simulated — the actual failure handling runs.
    if (fault === "restore") throw new Error("injected fault: destination restore failed (demo)");

    // [4-5] TRANSFER + RESTORE on destination. The dest pulls the snapshot from
    // the SOURCE's agent over HTTP. Pass the abort signal so a cancel during the
    // (long) transfer interrupts immediately instead of waiting it out.
    set("transferring");
    const restored = await jsonFetch<{ hostIp: string; bytes: number }>(
      `${dst}/vms/restore`, {
        method: "POST",
        signal: ac.signal,
        body: JSON.stringify({
          sandboxId: m.sandboxId, sourceUrl: src,
          cpu: sandbox.cpu, memoryMb: sandbox.memoryMb,
        }),
      },
    );
    set("restoring", { bytesTransferred: restored.bytes });
    ensureLive();

    // [6] RESUME destination before health — a paused guest can't answer a probe.
    set("resuming");
    await jsonFetch(`${dst}/vms/${m.sandboxId}/resume`, { method: "POST" });
    const pauseMs = now() - pauseStart; // VM frozen from A-pause to B-resume

    // [7] HEALTH — now B is running, so its guest agent can respond.
    set("health");
    if (!(await waitHealthy(dst, m.sandboxId))) throw new Error("destination unhealthy");

    // [8] CUTOVER — publish the guest port on B's host, repoint the proxy there.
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
  } catch (err) {
    const cancelled = ac.signal.aborted;
    await rollback(m, src, dst, pauseStart, proxy).catch(() => {});
    const phase: MigrationPhase = cancelled ? "cancelled" : pauseStart ? "rolled-back" : "failed";
    const reason = err instanceof Error ? err.message : String(err);
    set(phase, { error: cancelled ? "cancelled by user" : reason, finishedAt: now() });
  } finally {
    aborters.delete(m.id);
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

// Resume the source (never fenced) and tear down the half-built destination.
async function rollback(m: Migration, src: string, dst: string, pauseStart: number, proxy: Proxy) {
  if (!pauseStart) return; // never paused -> nothing to undo
  const sandbox = getSandbox(m.sandboxId)!;
  // pubHost/pubPort still point at A here (only updated after a good cutover).
  if (sandbox.pubHost && sandbox.pubPort) proxy.setTarget(sandbox.pubHost, sandbox.pubPort);
  await jsonFetch(`${src}/vms/${m.sandboxId}/resume`, { method: "POST" }).catch(() => {});
  await jsonFetch(`${dst}/vms/${m.sandboxId}`, { method: "DELETE" }).catch(() => {});
}
