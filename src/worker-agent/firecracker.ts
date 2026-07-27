// Drive the Firecracker binary directly: spawn one process per microVM and
// configure it over its unix-socket API. No config files, no wrappers.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fcRequest, waitForSocket } from "../shared/http.ts";
import { inNetns } from "./net.ts";

const FC_BIN = path.resolve("assets/firecracker");
const KERNEL = path.resolve("assets/vmlinux");
const GUEST_MAC = "06:00:AC:10:00:02"; // last 4 bytes = 172.16.0.2, matches guest netcfg

async function put(sock: string, p: string, body: unknown) {
  const r = await fcRequest(sock, "PUT", p, body);
  if (r.status >= 300) throw new Error(`FC PUT ${p} -> ${r.status}: ${r.body}`);
}
async function patch(sock: string, p: string, body: unknown) {
  const r = await fcRequest(sock, "PATCH", p, body);
  if (r.status >= 300) throw new Error(`FC PATCH ${p} -> ${r.status}: ${r.body}`);
}

function spawnFc(slot: number, sock: string, id: string, logPath: string): ChildProcess {
  fs.mkdirSync(path.dirname(logPath), { recursive: true }); // ensure the VM's work dir exists
  if (fs.existsSync(sock)) fs.rmSync(sock);
  const { cmd, args } = inNetns(slot, [FC_BIN, "--api-sock", sock, "--id", id]);
  const log = fs.openSync(logPath, "a");
  const child = spawn(cmd, args, { stdio: ["ignore", log, log] });
  fs.closeSync(log); // child keeps its own dup; don't leak the parent's fd
  return child;
}

export interface BootOpts {
  slot: number; sock: string; id: string; rootfsPath: string;
  vcpus: number; memMb: number; logPath: string;
}

// Cold boot a brand-new VM.
export async function bootVm(o: BootOpts): Promise<ChildProcess> {
  const child = spawnFc(o.slot, o.sock, o.id, o.logPath);
  await waitForSocket(o.sock);
  await put(o.sock, "/boot-source", {
    kernel_image_path: KERNEL,
    boot_args: "console=ttyS0 reboot=k panic=1 pci=off",
  });
  await put(o.sock, "/drives/rootfs", {
    drive_id: "rootfs", path_on_host: o.rootfsPath,
    is_root_device: true, is_read_only: false,
  });
  await put(o.sock, "/machine-config", { vcpu_count: o.vcpus, mem_size_mib: o.memMb });
  await put(o.sock, "/network-interfaces/eth0", {
    iface_id: "eth0", host_dev_name: "tap0", guest_mac: GUEST_MAC,
  });
  await put(o.sock, "/actions", { action_type: "InstanceStart" });
  return child;
}

export async function pauseVm(sock: string) { await patch(sock, "/vm", { state: "Paused" }); }
export async function resumeVm(sock: string) { await patch(sock, "/vm", { state: "Resumed" }); }

// Full snapshot. VM must already be paused. Writes vmstate + memfile into dir.
export async function createSnapshot(sock: string, dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  await put(sock, "/snapshot/create", {
    snapshot_type: "Full",
    snapshot_path: path.join(dir, "vmstate"),
    mem_file_path: path.join(dir, "memfile"),
  });
}

// Restore into a fresh process. tap0 + rootfs must already exist in this netns.
export async function restoreVm(o: BootOpts, snapshotDir: string): Promise<ChildProcess> {
  const child = spawnFc(o.slot, o.sock, o.id, o.logPath);
  await waitForSocket(o.sock);
  await put(o.sock, "/snapshot/load", {
    snapshot_path: path.join(snapshotDir, "vmstate"),
    mem_backend: { backend_path: path.join(snapshotDir, "memfile"), backend_type: "File" },
    resume_vm: false, // resume explicitly after health check + cutover
    enable_diff_snapshots: false,
  });
  return child;
}
