// In-memory registries. No DB — this is a demo controller, state lives in the
// control-plane process. ponytail: swap Maps for a real store only if the
// control-plane must survive restarts.
import { randomUUID } from "node:crypto";
import type { Migration, Sandbox } from "../shared/types.ts";

export interface SandboxRecord extends Sandbox {
  hostIp: string;   // VM's netns-internal address on its current worker host
  pubHost?: string; // published address the proxy targets (worker host IP)
  pubPort?: number; // published port on that host (from agent /publish)
}

const sandboxes = new Map<string, SandboxRecord>();
const migrations = new Map<string, Migration>();
// idempotency: an in-flight migration per (sandbox,destination) is reused.
const activeMigrationKey = new Map<string, string>();

// hyphen, not underscore: Firecracker's --id rejects '_' (must be [A-Za-z0-9-]).
export const newId = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

export const putSandbox = (s: SandboxRecord) => sandboxes.set(s.id, s);
export const getSandbox = (id: string) => sandboxes.get(id);
export const listSandboxes = () => [...sandboxes.values()];

export function putMigration(m: Migration) {
  migrations.set(m.id, m);
  return m;
}
export const getMigration = (id: string) => migrations.get(id);
export const listMigrations = () => [...migrations.values()].sort((a, b) => b.startedAt - a.startedAt);

export function migrationKey(sandboxId: string, dest: string) {
  return `${sandboxId}->${dest}`;
}
export function existingMigration(sandboxId: string, dest: string): Migration | undefined {
  const id = activeMigrationKey.get(migrationKey(sandboxId, dest));
  const m = id ? migrations.get(id) : undefined;
  // only "reuse" if still running
  return m && !["done", "failed", "rolled-back", "cancelled"].includes(m.phase) ? m : undefined;
}
export function claimMigration(sandboxId: string, dest: string, id: string) {
  activeMigrationKey.set(migrationKey(sandboxId, dest), id);
}
