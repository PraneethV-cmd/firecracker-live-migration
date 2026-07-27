// Shared types across control-plane, worker-agent and SDK.

export type Region = string; // "worker-a" | "worker-b" — a node/worker/region

export interface SandboxSpec {
  region: Region;
  cpu: number;
  memoryMb: number;
}

export interface Sandbox {
  id: string;
  region: Region;
  cpu: number;
  memoryMb: number;
  state: "booting" | "running" | "paused" | "migrating" | "stopped";
  ports: ExposedPort[];
}

export interface ExposedPort {
  guestPort: number;
  // Stable client-facing port on the proxy. Never changes across migrations.
  proxyPort: number;
}

// Migration is a linear state machine. Order matters: source is only fenced
// after the destination is confirmed healthy (see docs).
export const MIGRATION_PHASES = [
  "precheck",     // dest reachable + compatible (fail here => source untouched)
  "pausing",      // PATCH /vm {Paused} on source; client gap begins
  "snapshotting", // PUT /snapshot/create -> vmstate + memfile
  "copying-disk", // copy writable rootfs (FC won't flush it for us)
  "transferring", // move vmstate + memfile + rootfs to dest
  "restoring",    // new FC process on dest, PUT /snapshot/load (loads PAUSED)
  "resuming",     // PATCH /vm {Resumed} on dest — before health, so guest can answer
  "health",       // dest guest + server answering?
  "cutover",      // repoint proxy to dest; client stream resumes here
  "fencing",      // kill source FC + free its resources
  "done",
  "failed",
  "rolled-back",
] as const;
export type MigrationPhase = (typeof MIGRATION_PHASES)[number];

export interface Migration {
  id: string;
  sandboxId: string;
  from: Region;
  to: Region;
  phase: MigrationPhase;
  bytesTransferred: number;
  bytesTotal: number;
  startedAt: number;
  finishedAt?: number;
  pauseMs?: number;   // measured VM pause (pausing -> resumed)
  error?: string;
}

// --- worker-agent internal API payloads ---
export interface CreateVmReq { sandboxId: string; cpu: number; memoryMb: number; }
export interface VmInfo { sandboxId: string; hostIp: string; slot: number; state: string; }
export interface SnapshotRes { snapshotDir: string; bytes: number; }
export interface RestoreReq { sandboxId: string; snapshotDir: string; cpu: number; memoryMb: number; }
