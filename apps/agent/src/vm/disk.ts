import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { paths } from "../config";

export const vmDir = (id: string) => path.join(paths.vms, id);
export const snapshotDir = (id: string) => path.join(vmDir(id), "snapshot");
export const sockPath = (id: string) => path.join(vmDir(id), "fc.sock");
export const logPath = (id: string) => path.join(vmDir(id), "fc.log");

export const diskPath = (id: string) => path.join(paths.disks, `${id}.ext4`);

export function cloneRootfs(id: string): string {
  mkdirSync(paths.disks, { recursive: true });
  copyFileSync(paths.rootfsTemplate, diskPath(id));
  return diskPath(id);
}

export function dirSize(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
    const p = path.join(dir, e.name);
    return sum + (e.isDirectory() ? dirSize(p) : statSync(p).size);
  }, 0);
}

export const removeVmDir = (id: string) => rmSync(vmDir(id), { recursive: true, force: true });
