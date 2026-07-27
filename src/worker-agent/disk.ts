// Per-VM working directories + writable rootfs. FC won't flush block devices to
// their backing file, so the rootfs is copied explicitly during migration.
import fs from "node:fs";
import path from "node:path";

const ROOTFS_TEMPLATE = path.resolve("assets/rootfs.ext4");

export function vmDir(base: string, id: string): string {
  return path.join(base, "vms", id);
}

// New VM: give it a private writable copy of the template rootfs.
export function cloneRootfs(base: string, id: string): string {
  const dir = vmDir(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "rootfs.ext4");
  fs.copyFileSync(ROOTFS_TEMPLATE, dest);
  return dest;
}

export function snapshotDir(base: string, id: string): string {
  return path.join(vmDir(base, id), "snapshot");
}

export function dirSize(dir: string): number {
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    bytes += entry.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return bytes;
}

export function rmVmDir(base: string, id: string): void {
  fs.rmSync(vmDir(base, id), { recursive: true, force: true });
}
