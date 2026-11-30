import { $ } from "bun";

import { ENV } from "../config";

const WIDX = ENV.AGENT_INDEX;
const octet = (slot: number) => WIDX * 64 + slot;

export const nsName = (slot: number) => `fcns${WIDX}s${slot}`;
export const hostIpFor = (slot: number) => `172.17.${octet(slot)}.2`;
const hostVethIp = (slot: number) => `172.17.${octet(slot)}.1`;
const hostVeth = (slot: number) => `fch${WIDX}s${slot}`;
const nsVeth = (slot: number) => `fcp${WIDX}s${slot}`;

export async function setupVmNet(slot: number): Promise<{ hostIp: string }> {
  const ns = nsName(slot);
  const hostIp = hostIpFor(slot);
  await teardownVmNet(slot);

  await $`ip netns add ${ns}`;
  await $`ip netns exec ${ns} ip tuntap add tap0 mode tap`;
  await $`ip netns exec ${ns} ip addr add 172.16.0.1/30 dev tap0`;
  await $`ip netns exec ${ns} ip link set tap0 up`;
  await $`ip netns exec ${ns} ip link set lo up`;

  await $`ip link add ${hostVeth(slot)} type veth peer name ${nsVeth(slot)}`;
  await $`ip link set ${nsVeth(slot)} netns ${ns}`;
  await $`ip addr add ${hostVethIp(slot)}/30 dev ${hostVeth(slot)}`;
  await $`ip link set ${hostVeth(slot)} up`;
  await $`ip netns exec ${ns} ip addr add ${hostIp}/30 dev ${nsVeth(slot)}`;
  await $`ip netns exec ${ns} ip link set ${nsVeth(slot)} up`;

  await $`ip netns exec ${ns} sysctl -qw net.ipv4.ip_forward=1`;
  await $`ip netns exec ${ns} iptables -t nat -A PREROUTING -d ${hostIp} -j DNAT --to-destination 172.16.0.2`;
  await $`ip netns exec ${ns} iptables -t nat -A POSTROUTING -s 172.16.0.2 -j SNAT --to-source ${hostIp}`;
  return { hostIp };
}

export async function teardownVmNet(slot: number): Promise<void> {
  await $`ip netns del ${nsName(slot)}`.quiet().nothrow();
  await $`ip link del ${hostVeth(slot)}`.quiet().nothrow();
}

export const inNetns = (slot: number, argv: string[]) => [
  "ip",
  "netns",
  "exec",
  nsName(slot),
  ...argv,
];
