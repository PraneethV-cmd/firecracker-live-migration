import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

import type { SNAPSHOT_FILES } from "@ferry/agent-contract";
import { snapshotFilePath } from "@ferry/agent-contract";
import { ORPCError } from "@orpc/server";

import { ENV } from "../config";
import {
  cloneRootfs,
  diskPath,
  dirSize,
  logPath,
  removeVmDir,
  snapshotDir,
  sockPath,
} from "./disk";
import {
  bootVm,
  createSnapshot,
  pauseVm,
  restoreVm,
  resumeVm,
  type FcProcess,
} from "./firecracker";
import { GUEST_AGENT_PORT, guestRpc, tcpProbe } from "./guest";
import { setupVmNet, teardownVmNet } from "./net";

interface Vm {
  id: string;
  slot: number;
  sock: string;
  proc: FcProcess;
  hostIp: string;
  forwarders: Bun.Subprocess[];
}

const vms = new Map<string, Vm>();
let nextSlot = 0;

function mustVm(id: string): Vm {
  const vm = vms.get(id);
  if (!vm) throw new ORPCError("NOT_FOUND", { message: `no such vm ${id}` });
  return vm;
}

async function waitForGuest(hostIp: string, attempts = 80) {
  for (let i = 0; i < attempts; i++) {
    if (await tcpProbe(hostIp, GUEST_AGENT_PORT, 500)) return true;
    await Bun.sleep(500);
  }
  return false;
}

export async function createVm(id: string, cpu: number, memMb: number) {
  const slot = nextSlot++;
  const { hostIp } = await setupVmNet(slot);
  const proc = await bootVm({
    slot,
    sock: sockPath(id),
    id,
    rootfsPath: cloneRootfs(id),
    vcpus: cpu,
    memMb,
    logPath: logPath(id),
  });
  vms.set(id, { id, slot, sock: sockPath(id), proc, hostIp, forwarders: [] });
  if (!(await waitForGuest(hostIp))) {
    await fence(id);
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: `guest ${id} unreachable after boot` });
  }
  return { hostIp };
}

export async function fence(id: string) {
  const vm = vms.get(id);
  if (!vm) return;
  for (const f of vm.forwarders) f.kill("SIGKILL");
  vm.proc.kill("SIGKILL");
  await teardownVmNet(vm.slot);
  removeVmDir(id);
  vms.delete(id);
}

export const writeFile = (id: string, filePath: string, contentB64: string) =>
  guestRpc(mustVm(id).hostIp, { op: "write", path: filePath, content_b64: contentB64 });

export const exec = (id: string, command: string, background: boolean) =>
  guestRpc(mustVm(id).hostIp, { op: "exec", command, background });

export const pause = (id: string) => pauseVm(mustVm(id).sock);
export const resume = (id: string) => resumeVm(mustVm(id).sock);

export async function snapshot(id: string) {
  const vm = mustVm(id);
  await pauseVm(vm.sock);
  await createSnapshot(vm.sock, snapshotDir(id));
  return { bytes: dirSize(snapshotDir(id)) + statSync(diskPath(id)).size };
}

async function download(url: string, dest: string) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${ENV.AGENT_TOKEN}` } });
  if (!res.ok) throw new Error(`download ${url} -> ${res.status}`);
  return Bun.write(dest, res);
}

export async function restore(id: string, sourceUrl: string, cpu: number, memMb: number) {
  const slot = nextSlot++;
  const { hostIp } = await setupVmNet(slot);
  const snapDir = snapshotDir(id);
  mkdirSync(snapDir, { recursive: true });
  mkdirSync(path.dirname(diskPath(id)), { recursive: true });

  let bytes = 0;
  for (const file of ["vmstate", "memfile"] as const) {
    bytes += await download(`${sourceUrl}${snapshotFilePath(id, file)}`, path.join(snapDir, file));
  }
  const disk = diskPath(id);
  bytes += await download(`${sourceUrl}${snapshotFilePath(id, "rootfs.ext4")}`, `${disk}.tmp`);
  renameSync(`${disk}.tmp`, disk);

  const proc = await restoreVm(
    { slot, sock: sockPath(id), id, rootfsPath: disk, vcpus: cpu, memMb, logPath: logPath(id) },
    snapDir,
  );
  vms.set(id, { id, slot, sock: sockPath(id), proc, hostIp, forwarders: [] });
  return { hostIp, bytes };
}

export function publish(id: string, guestPort: number) {
  const vm = mustVm(id);
  const port = 20000 + ENV.AGENT_INDEX * 100 + vm.slot;
  vm.forwarders.push(
    Bun.spawn(["socat", `TCP-LISTEN:${port},fork,reuseaddr`, `TCP:${vm.hostIp}:${guestPort}`], {
      stdio: ["ignore", "ignore", "ignore"],
    }),
  );
  return { host: ENV.AGENT_PUBLIC_HOST, port };
}

export async function health(id: string) {
  const vm = vms.get(id);
  return { healthy: vm ? await tcpProbe(vm.hostIp, GUEST_AGENT_PORT) : false };
}

export function snapshotFile(id: string, file: (typeof SNAPSHOT_FILES)[number]) {
  const p = file === "rootfs.ext4" ? diskPath(id) : path.join(snapshotDir(id), file);
  return existsSync(p) ? p : null;
}
