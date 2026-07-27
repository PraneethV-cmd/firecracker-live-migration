// VM lifecycle for one worker node: the registry plus every operation the HTTP
// layer exposes. Kept transport-agnostic so app.ts (Hono) stays thin and the
// logic is unit-testable.
import net from "node:net";
import path from "node:path";
import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sleep } from "../shared/http.ts";
import { HttpError } from "../shared/validate.ts";
import { setupVmNet, teardownVmNet } from "./net.ts";
import { bootVm, restoreVm, pauseVm, resumeVm, createSnapshot } from "./firecracker.ts";
import { cloneRootfs, diskPath, vmDir, snapshotDir, dirSize, rmVmDir } from "./disk.ts";

export const NAME = process.env.AGENT_NAME ?? "worker";
export const PORT = Number(process.env.AGENT_PORT ?? 7001);
const BASE = path.resolve("run", NAME);
const PUBLIC_HOST = process.env.AGENT_PUBLIC_HOST ?? "127.0.0.1"; // routable IP on cloud
const WIDX = Number(process.env.AGENT_INDEX ?? 0); // worker index; separates host ports too
export const SNAP_FILES = ["vmstate", "memfile", "rootfs.ext4"] as const;
export const SAFE_ID = /^[A-Za-z0-9_-]+$/; // ids reach the filesystem — reject path traversal

interface Vm {
  id: string; slot: number; sock: string; child: ChildProcess;
  cpu: number; memMb: number; hostIp: string; socats: ChildProcess[];
}
const vms = new Map<string, Vm>();
let nextSlot = 0;

const sockPath = (id: string) => path.join(vmDir(BASE, id), "fc.sock");
const logPath = (id: string) => path.join(vmDir(BASE, id), "fc.log");

export const getVm = (id: string) => vms.get(id);
export function mustVm(id: string): Vm {
  const vm = vms.get(id);
  if (!vm) throw new HttpError(404, `no such vm ${id}`);
  return vm;
}

// Stream a file to disk from a peer worker's HTTP endpoint; returns bytes.
async function downloadFile(url: string, dest: string): Promise<number> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download ${url} -> ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(dest));
  return fs.statSync(dest).size;
}

// Talk to the in-guest agent over the VM network (newline-delimited JSON).
function guestRpc(hostIp: string, req: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.connect(9000, hostIp, () => c.write(JSON.stringify(req) + "\n"));
    let buf = "";
    c.on("data", (d) => { buf += d; if (buf.includes("\n")) { c.end(); resolve(JSON.parse(buf)); } });
    c.on("error", reject);
    c.setTimeout(5000, () => { c.destroy(); reject(new Error("guest rpc timeout")); });
  });
}

function tcpProbe(host: string, port: number, timeout = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(port, host, () => { c.end(); resolve(true); });
    c.on("error", () => resolve(false));
    c.setTimeout(timeout, () => { c.destroy(); resolve(false); });
  });
}

const publicVm = (vm: Vm) => ({ sandboxId: vm.id, hostIp: vm.hostIp, slot: vm.slot, state: "running" });

export async function createVm(id: string, cpu: number, memMb: number) {
  if (!SAFE_ID.test(id)) throw new HttpError(400, "invalid sandboxId");
  const slot = nextSlot++;
  const netcfg = await setupVmNet(slot);
  const rootfs = cloneRootfs(id);
  const child = await bootVm({ slot, sock: sockPath(id), id, rootfsPath: rootfs, vcpus: cpu, memMb, logPath: logPath(id) });
  const vm: Vm = { id, slot, sock: sockPath(id), child, cpu, memMb, hostIp: netcfg.hostIp, socats: [] };
  vms.set(id, vm);
  // Block until the in-guest agent answers (guest boot takes ~10s); fail cleanly otherwise.
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    ready = await tcpProbe(netcfg.hostIp, 9000, 500);
    if (!ready) await sleep(500);
  }
  if (!ready) { await fence(id); throw new Error(`guest ${id} unreachable after boot`); }
  return publicVm(vm);
}

export async function fence(id: string): Promise<void> {
  const vm = vms.get(id);
  if (!vm) return;
  for (const s of vm.socats) s.kill("SIGKILL"); // stop publishing this VM's ports
  vm.child.kill("SIGKILL");
  await teardownVmNet(vm.slot);
  rmVmDir(BASE, id);
  vms.delete(id);
}

export const writeFile = (id: string, p: string, content_b64: string) =>
  guestRpc(mustVm(id).hostIp, { op: "write", path: p, content_b64 });
export const exec = (id: string, command: string, background: boolean) =>
  guestRpc(mustVm(id).hostIp, { op: "exec", command, background });
export const pause = async (id: string) => { await pauseVm(mustVm(id).sock); return { ok: true }; };
export const resume = async (id: string) => { await resumeVm(mustVm(id).sock); return { ok: true }; };

export async function snapshot(id: string) {
  const vm = mustVm(id);
  await pauseVm(vm.sock);
  const dir = snapshotDir(BASE, vm.id);
  await createSnapshot(vm.sock, dir);
  // rootfs lives at its own stable path (served on demand); report its size too.
  return { bytes: dirSize(dir) + fs.statSync(diskPath(vm.id)).size };
}

export async function restore(sandboxId: string, sourceUrl: string, cpu: number, memMb: number) {
  if (!SAFE_ID.test(sandboxId)) throw new HttpError(400, "invalid sandboxId");
  const slot = nextSlot++;
  const netcfg = await setupVmNet(slot);
  const snapDir = path.join(vmDir(BASE, sandboxId), "snapshot");
  fs.mkdirSync(snapDir, { recursive: true });
  // Transfer: pull vmstate + memfile into our snapshot dir, and the rootfs to its
  // stable path (baked into the snapshot). Atomic rename so an in-place source
  // disk (single-host) keeps its own inode.
  let bytes = 0;
  for (const name of ["vmstate", "memfile"]) {
    bytes += await downloadFile(`${sourceUrl}/vms/${sandboxId}/snapshot-file?name=${name}`, path.join(snapDir, name));
  }
  const disk = diskPath(sandboxId);
  fs.mkdirSync(path.dirname(disk), { recursive: true });
  bytes += await downloadFile(`${sourceUrl}/vms/${sandboxId}/snapshot-file?name=rootfs.ext4`, `${disk}.tmp`);
  fs.renameSync(`${disk}.tmp`, disk);
  const child = await restoreVm(
    { slot, sock: sockPath(sandboxId), id: sandboxId, rootfsPath: disk, vcpus: cpu, memMb, logPath: logPath(sandboxId) },
    snapDir,
  );
  vms.set(sandboxId, { id: sandboxId, slot, sock: sockPath(sandboxId), child, cpu, memMb, hostIp: netcfg.hostIp, socats: [] });
  return { hostIp: netcfg.hostIp, slot, bytes };
}

// Publish a guest port on this host's routable interface via socat, so a proxy
// on another host can reach the VM.
export function publish(id: string, guestPort: number): { host: string; port: number } {
  const vm = mustVm(id);
  const hostPort = 20000 + WIDX * 100 + vm.slot; // unique per VM AND per worker on a shared host
  const s = spawn("socat", [`TCP-LISTEN:${hostPort},fork,reuseaddr`, `TCP:${vm.hostIp}:${guestPort}`], { stdio: "ignore" });
  vm.socats.push(s);
  return { host: PUBLIC_HOST, port: hostPort };
}

export async function health(id: string) {
  const vm = vms.get(id);
  if (!vm) return { healthy: false };
  return { healthy: await tcpProbe(vm.hostIp, 9000), hostIp: vm.hostIp };
}

export const info = (id: string) => {
  const vm = vms.get(id);
  return vm ? publicVm(vm) : { state: "stopped" };
};

// Resolve a snapshot file to serve to a peer worker; null = not found / invalid.
export function snapshotFilePath(id: string, name: string): string | null {
  if (!SAFE_ID.test(id) || !(SNAP_FILES as readonly string[]).includes(name)) return null;
  const p = name === "rootfs.ext4" ? diskPath(id) : path.join(snapshotDir(BASE, id), name);
  return fs.existsSync(p) ? p : null;
}
