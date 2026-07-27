// Per-VM working directories + the writable-disk and snapshot file movement.
// Firecracker does NOT flush block devices into their backing file for you, so
// the rootfs.ext4 must be copied explicitly as part of migration.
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

// Copy a directory tree, returning total bytes moved. This IS the "transfer":
// locally it's a copy on the shared fs; on two hosts swap for scp/rsync (same
// call site). ponytail: cp now, scp when workers are on different machines.
export function copyDir(src: string, dest: string): number {
  fs.mkdirSync(dest, { recursive: true });
  let bytes = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) bytes += copyDir(s, d);
    else {
      fs.copyFileSync(s, d);
      bytes += fs.statSync(d).size;
    }
  }
  return bytes;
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
