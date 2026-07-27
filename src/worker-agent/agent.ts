// Worker agent: one per node. Owns the Firecracker processes, netns/TAPs and
// working dirs for its VMs. Symmetric — can be a migration source or destination.
import http from "node:http";
import net from "node:net";
import path from "node:path";
import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sleep } from "../shared/http.ts";
import { HttpError, statusOf } from "../shared/validate.ts";
import { setupVmNet, teardownVmNet } from "./net.ts";
import { bootVm, restoreVm, pauseVm, resumeVm, createSnapshot } from "./firecracker.ts";
import { cloneRootfs, diskPath, vmDir, snapshotDir, dirSize, rmVmDir } from "./disk.ts";

const NAME = process.env.AGENT_NAME ?? "worker";
const PORT = Number(process.env.AGENT_PORT ?? 7001);
const BASE = path.resolve("run", NAME);
// Address other machines use to reach this host; set to the routable IP on cloud.
const PUBLIC_HOST = process.env.AGENT_PUBLIC_HOST ?? "127.0.0.1";
const WIDX = Number(process.env.AGENT_INDEX ?? 0); // worker index; separates host ports too
const SNAP_FILES = ["vmstate", "memfile", "rootfs.ext4"]; // what travels between hosts
const SAFE_ID = /^[A-Za-z0-9_-]+$/; // sandbox ids reach the filesystem — reject path traversal

interface Vm {
  id: string; slot: number; sock: string; child: ChildProcess;
  cpu: number; memMb: number; hostIp: string; socats: ChildProcess[];
}
const vms = new Map<string, Vm>();
let nextSlot = 0;

function mustVm(id: string): Vm {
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

// Publish a guest port on THIS host's routable interface via socat, so a proxy
// on another host can reach the VM. Returns the host-reachable address.
function publishPort(vm: Vm, guestPort: number): { host: string; port: number } {
  const hostPort = 20000 + WIDX * 100 + vm.slot; // unique per VM AND per worker on a shared host
  const s = spawn("socat", [`TCP-LISTEN:${hostPort},fork,reuseaddr`, `TCP:${vm.hostIp}:${guestPort}`], { stdio: "ignore" });
  vm.socats.push(s);
  return { host: PUBLIC_HOST, port: hostPort };
}

const sockPath = (id: string) => path.join(vmDir(BASE, id), "fc.sock");
const logPath = (id: string) => path.join(vmDir(BASE, id), "fc.log");

// Talk to the in-guest agent over the VM network (newline-delimited JSON).
function guestRpc(hostIp: string, req: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.connect(9000, hostIp, () => c.write(JSON.stringify(req) + "\n"));
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) { c.end(); resolve(JSON.parse(buf)); }
    });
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

async function createVm(id: string, cpu: number, memMb: number): Promise<Vm> {
  const slot = nextSlot++;
  const netcfg = await setupVmNet(slot);
  const rootfs = cloneRootfs(id);
  const sock = sockPath(id);
  const child = await bootVm({ slot, sock, id, rootfsPath: rootfs, vcpus: cpu, memMb, logPath: logPath(id) });
  const vm: Vm = { id, slot, sock, child, cpu, memMb, hostIp: netcfg.hostIp, socats: [] };
  vms.set(id, vm);
  // Block until the in-guest agent answers (guest boot takes ~10s); fail cleanly otherwise.
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    ready = await tcpProbe(netcfg.hostIp, 9000, 500);
    if (!ready) await sleep(500);
  }
  if (!ready) { await fence(id); throw new Error(`guest ${id} unreachable after boot`); }
  return vm;
}

async function fence(id: string): Promise<void> {
  const vm = vms.get(id);
  if (!vm) return;
  for (const s of vm.socats) s.kill("SIGKILL"); // stop publishing this VM's ports
  vm.child.kill("SIGKILL");
  await teardownVmNet(vm.slot);
  rmVmDir(BASE, id);
  vms.delete(id);
}

// --- routing ---
type Handler = (m: RegExpMatchArray, body: any) => Promise<unknown>;
const routes: [string, RegExp, Handler][] = [
  ["POST", /^\/vms$/, async (_m, b) => {
    if (!SAFE_ID.test(b.sandboxId ?? "")) throw new HttpError(400, "invalid sandboxId");
    const vm = await createVm(b.sandboxId, b.cpu, b.memoryMb);
    return { sandboxId: vm.id, hostIp: vm.hostIp, slot: vm.slot, state: "running" };
  }],
  ["PUT", /^\/vms\/([^/]+)\/files$/, async (m, b) => {
    const vm = mustVm(m[1]);
    return guestRpc(vm.hostIp, { op: "write", path: b.path, content_b64: b.content_b64 });
  }],
  ["POST", /^\/vms\/([^/]+)\/exec$/, async (m, b) => {
    const vm = mustVm(m[1]);
    return guestRpc(vm.hostIp, { op: "exec", command: b.command, background: b.background });
  }],
  ["POST", /^\/vms\/([^/]+)\/pause$/, async (m) => { await pauseVm(mustVm(m[1]).sock); return { ok: true }; }],
  ["POST", /^\/vms\/([^/]+)\/resume$/, async (m) => { await resumeVm(mustVm(m[1]).sock); return { ok: true }; }],
  ["POST", /^\/vms\/([^/]+)\/snapshot$/, async (m) => {
    const vm = mustVm(m[1]);
    await pauseVm(vm.sock);
    const dir = snapshotDir(BASE, vm.id);
    await createSnapshot(vm.sock, dir);
    // rootfs lives at its own stable path (served on demand); report its size too.
    return { bytes: dirSize(dir) + fs.statSync(diskPath(vm.id)).size };
  }],
  ["POST", /^\/vms\/restore$/, async (_m, b) => {
    const { sandboxId, sourceUrl, cpu, memoryMb } = b;
    if (!SAFE_ID.test(sandboxId ?? "")) throw new HttpError(400, "invalid sandboxId");
    const slot = nextSlot++;
    const netcfg = await setupVmNet(slot);
    const snapDir = path.join(vmDir(BASE, sandboxId), "snapshot");
    fs.mkdirSync(snapDir, { recursive: true });
    // The transfer: pull vmstate + memfile into our snapshot dir, and the rootfs
    // to its stable path (the path baked into the snapshot). Atomic rename so an
    // in-place source disk (single-host) keeps its own inode.
    let bytes = 0;
    for (const name of ["vmstate", "memfile"]) {
      bytes += await downloadFile(`${sourceUrl}/vms/${sandboxId}/snapshot-file?name=${name}`, path.join(snapDir, name));
    }
    const disk = diskPath(sandboxId);
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    bytes += await downloadFile(`${sourceUrl}/vms/${sandboxId}/snapshot-file?name=rootfs.ext4`, `${disk}.tmp`);
    fs.renameSync(`${disk}.tmp`, disk);
    const child = await restoreVm(
      { slot, sock: sockPath(sandboxId), id: sandboxId, rootfsPath: disk, vcpus: cpu, memMb: memoryMb, logPath: logPath(sandboxId) },
      snapDir,
    );
    vms.set(sandboxId, { id: sandboxId, slot, sock: sockPath(sandboxId), child, cpu, memMb: memoryMb, hostIp: netcfg.hostIp, socats: [] });
    return { hostIp: netcfg.hostIp, slot, bytes };
  }],
  // Publish a guest port on this host's routable interface for the proxy to target.
  ["POST", /^\/vms\/([^/]+)\/publish$/, async (m, b) => {
    return publishPort(mustVm(m[1]), b.guestPort);
  }],
  ["GET", /^\/vms\/([^/]+)\/health$/, async (m) => {
    const vm = vms.get(m[1]);
    if (!vm) return { healthy: false };
    return { healthy: await tcpProbe(vm.hostIp, 9000), hostIp: vm.hostIp };
  }],
  ["DELETE", /^\/vms\/([^/]+)$/, async (m) => { await fence(m[1]); return { ok: true }; }],
  ["GET", /^\/vms\/([^/]+)$/, async (m) => {
    const vm = vms.get(m[1]);
    return vm ? { sandboxId: vm.id, hostIp: vm.hostIp, slot: vm.slot, state: "running" } : { state: "stopped" };
  }],
];

// Serve a snapshot file to a peer worker (raw bytes; handled before the JSON router).
function serveSnapshotFile(url: string, res: http.ServerResponse) {
  const [pathPart, query] = url.split("?");
  const id = pathPart.split("/")[2];
  const name = new URLSearchParams(query ?? "").get("name") ?? "";
  if (!SAFE_ID.test(id) || !SNAP_FILES.includes(name)) { res.writeHead(400); return res.end(); }
  const p = name === "rootfs.ext4" ? diskPath(id) : path.join(snapshotDir(BASE, id), name);
  if (!fs.existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fs.statSync(p).size) });
  fs.createReadStream(p).pipe(res);
}

http.createServer((req, res) => {
  const rawUrl = req.url ?? "";
  if (req.method === "GET" && rawUrl.startsWith("/vms/") && rawUrl.includes("/snapshot-file")) {
    return serveSnapshotFile(rawUrl, res);
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const url = req.url ?? "";
    for (const [method, re, handler] of routes) {
      const m = url.match(re);
      if (req.method === method && m) {
        try {
          const out = await handler(m, body ? JSON.parse(body) : {});
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify(out));
        } catch (e: any) {
          res.writeHead(statusOf(e, 500), { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: String(e?.message ?? e) }));
        }
      }
    }
    res.writeHead(404); res.end();
  });
}).listen(PORT, () => console.log(`[agent ${NAME}] listening on :${PORT}, base=${BASE}`));
