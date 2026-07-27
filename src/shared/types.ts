// Shared types across control-plane, worker-agent and SDK.

export type Region = string; // a node/worker/region, e.g. "worker-a"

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
  proxyPort: number; // stable client-facing port; never changes across migrations
}

// Linear migration state machine. Order matters: source is fenced only after the
// destination is healthy, so there's never more than one live VM.
export const MIGRATION_PHASES = [
  "precheck",     // dest reachable + compatible (fail here => source untouched)
  "pausing",      // PATCH /vm {Paused} on source; client gap begins
  "snapshotting", // PUT /snapshot/create -> vmstate + memfile
  "copying-disk", // copy writable rootfs (FC won't flush it for us)
  "transferring", // move vmstate + memfile + rootfs to dest
  "restoring",    // new FC process on dest, PUT /snapshot/load (loads PAUSED)
  "resuming",     // PATCH /vm {Resumed} on dest — before health, so guest can answer
  "health",       // dest guest answering?
  "cutover",      // repoint proxy to dest; client stream resumes here
  "fencing",      // kill source FC + free its resources
  "done",
  "failed",
  "rolled-back",
  "cancelled",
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
  pauseMs?: number; // measured VM pause (pausing -> resumed)
  error?: string;
  timings: { phase: MigrationPhase; ms: number }[]; // how long each phase took
}
