// Per-VM networking. One network namespace per VM so every guest can use the
// SAME internal IP/MAC (172.16.0.2) — that's what makes snapshot restore need
// zero guest netconfig. A veth pair exposes each VM to the host at a UNIQUE
// address (172.17.<slot>.2), which is what the proxy dials.
//
//   host ── fch<slot> 172.17.<slot>.1 ─┐
//                                       veth
//   netns fcns<slot> ── fcp<slot> 172.17.<slot>.2   (DNAT -> guest)
//                    └─ tap0       172.16.0.1  ── guest eth0 172.16.0.2
//
// ponytail: iptables DNAT/SNAT per netns. Correct and simple; a bridge would be
// fewer rules only once there are many VMs. Upgrade to a bridge if slot count grows.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function sh(cmd: string, args: string[]): Promise<void> {
  await exec(cmd, args);
}
// run a command inside the VM's netns
function ns(slot: number) {
  return (cmd: string, ...args: string[]) => sh("ip", ["netns", "exec", nsName(slot), cmd, ...args]);
}

// Both workers share ONE host, so netns names, veth names and host-side subnets
// must be unique per worker — not just per VM. AGENT_INDEX (0=worker-a, 1=…)
// carves out a distinct address block and name prefix for each worker.
const WIDX = Number(process.env.AGENT_INDEX ?? 0);
const octet = (slot: number) => WIDX * 64 + slot; // 0..63 for w0, 64..127 for w1

export const nsName = (slot: number) => `fcns${WIDX}s${slot}`;
export const tapName = () => "tap0"; // identical in every netns — required for clean restore
export const hostIpFor = (slot: number) => `172.17.${octet(slot)}.2`;
const hostVethIp = (slot: number) => `172.17.${octet(slot)}.1`;
const hostVethName = (slot: number) => `fch${WIDX}s${slot}`;

export interface VmNet { slot: number; netns: string; tap: string; hostIp: string; }

export async function setupVmNet(slot: number): Promise<VmNet> {
  const nsn = nsName(slot);
  const nsx = ns(slot);
  const hostVeth = hostVethName(slot);
  const nsVeth = `fcp${WIDX}s${slot}`;

  // Self-heal: clear any stale namespace/veth left by a crashed or uncleaned
  // previous run for this slot, so "File exists" can't block a fresh setup.
  await teardownVmNet(slot);
  await sh("ip", ["netns", "add", nsn]);

  // tap0 inside the netns — this is what Firecracker attaches to.
  await nsx("ip", "tuntap", "add", "tap0", "mode", "tap");
  await nsx("ip", "addr", "add", "172.16.0.1/30", "dev", "tap0");
  await nsx("ip", "link", "set", "tap0", "up");
  await nsx("ip", "link", "set", "lo", "up");

  // veth pair: one end on the host, one end pushed into the netns.
  await sh("ip", ["link", "add", hostVeth, "type", "veth", "peer", "name", nsVeth]);
  await sh("ip", ["link", "set", nsVeth, "netns", nsn]);
  await sh("ip", ["addr", "add", `${hostVethIp(slot)}/30`, "dev", hostVeth]);
  await sh("ip", ["link", "set", hostVeth, "up"]);
  await nsx("ip", "addr", "add", `${hostIpFor(slot)}/30`, "dev", nsVeth);
  await nsx("ip", "link", "set", nsVeth, "up");

  // Route host->guest: DNAT anything hitting the netns peer IP to the guest,
  // SNAT replies back so the host sees them coming from the address it dialed.
  await nsx("sh", "-c", "echo 1 > /proc/sys/net/ipv4/ip_forward");
  await nsx("iptables", "-t", "nat", "-A", "PREROUTING", "-d", hostIpFor(slot), "-j", "DNAT", "--to-destination", "172.16.0.2");
  await nsx("iptables", "-t", "nat", "-A", "POSTROUTING", "-s", "172.16.0.2", "-j", "SNAT", "--to-source", hostIpFor(slot));

  return { slot, netns: nsn, tap: "tap0", hostIp: hostIpFor(slot) };
}

export async function teardownVmNet(slot: number): Promise<void> {
  // Deleting the netns takes tap0 + the peer veth with it; host veth then dies.
  await sh("ip", ["netns", "del", nsName(slot)]).catch(() => {});
  await sh("ip", ["link", "del", hostVethName(slot)]).catch(() => {});
}

// Wrap a Firecracker argv so it runs inside the VM's netns (so it sees tap0).
export function inNetns(slot: number, argv: string[]): { cmd: string; args: string[] } {
  return { cmd: "ip", args: ["netns", "exec", nsName(slot), ...argv] };
}
