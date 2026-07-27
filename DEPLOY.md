# Two-host / two-region deployment (GCP)

The same code runs single-host (local demo) or across two hosts. Two-host mode
is turned on entirely by environment variables — no code changes.

## What changes vs. local
- Agents run **standalone** on each host (control-plane does NOT spawn them):
  `SPAWN_AGENTS=false`.
- The control-plane points at remote agents: `WORKER_A_URL`, `WORKER_B_URL`.
- Each agent advertises a **routable** address for its VMs: `AGENT_PUBLIC_HOST`
  (the host's internal IP). A per-VM `socat` publishes the guest port there.
- Snapshot transfer is a **network pull**: the destination downloads the memory
  + disk from the source agent over HTTP (`GET /vms/:id/snapshot-file`).

Everything else — state machine, netns-per-VM, fence-after-health, rollback — is
identical. Both hosts must have the **same pinned Firecracker + kernel** (that's
"compatible hosts"; `fetch-assets.sh` pins them).

## 0. Test the new path locally FIRST (free)
In the Lima VM: `sudo apt-get install -y socat`, then run the normal local demo
(`sudo -E node ... server.ts` + `node ... demo.ts`). This exercises publish +
HTTP-pull single-host before you pay for anything.

## 1. Create two nested-virt VMs (different zones = "regions")
```bash
for z in us-central1-a europe-west1-b; do
  n=fc-$(echo $z | cut -d- -f1-2)
  gcloud compute instances create $n \
    --zone=$z --machine-type=n2-standard-4 \
    --enable-nested-virtualization \
    --image-family=ubuntu-2204-lts --image-project=ubuntu-os-cloud \
    --boot-disk-size=30GB
done
```
Note each instance's **internal IP** (`gcloud compute instances list`).
Call them A_IP and B_IP.

## 2. Firewall: let the two hosts talk (agent APIs + published ports)
```bash
gcloud compute firewall-rules create fc-internal \
  --network=default --direction=INGRESS \
  --allow=tcp:7001-7002,tcp:20000-20300 \
  --source-ranges=10.128.0.0/9    # adjust to your VPC's internal range
```

## 3. On BOTH hosts: install + fetch identical assets
```bash
gcloud compute ssh <instance> --zone=<zone>
sudo apt-get update && sudo apt-get install -y nodejs npm iproute2 iptables python3 e2fsprogs git socat
git clone <your-repo> && cd <repo> && npm install
bash scripts/fetch-assets.sh && bash scripts/build-rootfs.sh
test -e /dev/kvm && echo "KVM OK"
```

## 4. Start the agents (one per host, as root — they touch netns/TAP)
Host A:
```bash
export AGENT_NAME=worker-a AGENT_PORT=7001 AGENT_INDEX=0 AGENT_PUBLIC_HOST=<A_IP>
sudo -E node --import tsx src/worker-agent/agent.ts
```
Host B:
```bash
export AGENT_NAME=worker-b AGENT_PORT=7002 AGENT_INDEX=0 AGENT_PUBLIC_HOST=<B_IP>
sudo -E node --import tsx src/worker-agent/agent.ts
```
(AGENT_INDEX=0 on both is fine — they're separate hosts, so no name/port clash.)

## 5. Start the control-plane (on Host A, pointing at both agents)
```bash
export SPAWN_AGENTS=false
export WORKER_A_URL=http://<A_IP>:7001
export WORKER_B_URL=http://<B_IP>:7002
node --import tsx src/control-plane/server.ts       # no sudo needed here
```

## 6. Run the demo (on Host A)
```bash
node --import tsx demo/demo.ts
```
The proxy (on Host A) targets `A_IP:2000x` before migration and `B_IP:2010x`
after cutover; the snapshot is pulled from A to B over `:7001`. Same report,
now across two regions.

## 7. Tear down (stop billing)
```bash
gcloud compute instances delete fc-<zone1> fc-<zone2> --zone=... --quiet
gcloud compute firewall-rules delete fc-internal --quiet
```

## Notes / ceilings (ponytail)
- Snapshot transfer over plain HTTP on the VPC. Add TLS/auth for untrusted
  networks. Cross-region bandwidth also dominates pause time — a 512 MB VM
  moving between continents pauses longer than locally.
- `socat` publish is one process per exposed port; fine for the demo, swap for a
  host-level DNAT rule if you expose many ports.
