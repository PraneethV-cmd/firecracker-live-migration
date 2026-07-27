// LIVE reliability tests — run against a real running stack (Linux/KVM host):
//
//   make local-up      # terminal 1
//   make test-live     # terminal 2
//
// Covers what the brief says gets tested: successful migration with an
// idempotent repeated request, A->B->A under load, an interrupted transfer
// (worker-b's agent is SIGKILLed mid-migration -> rollback), and an unavailable
// destination. worker-b is left dead at the end — restart with make local-up.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { execSync } from "node:child_process";

const API = process.env.CONTROL_BASE ?? "http://127.0.0.1:8080";
const J = { "content-type": "application/json" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const post = (p: string, b: unknown) =>
  fetch(`${API}${p}`, { method: "POST", headers: J, body: JSON.stringify(b) }).then((r) => r.json());
const get = (p: string) => fetch(`${API}${p}`).then((r) => r.json());

interface Ev { boot_id: string; pid: number; counter: number }
const events: Ev[] = [];
let sandboxId = "";
let stream: net.Socket;

async function waitTerminal(migId: string, timeoutMs = 120_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const m = await get(`/v1/sandboxes/${sandboxId}/migrations/${migId}`);
    if (["done", "failed", "rolled-back"].includes(m.phase)) return m;
    await sleep(300);
  }
  throw new Error("migration did not reach a terminal phase");
}

// Stream must keep producing NEW events with the SAME pid — the continuity proof.
async function assertStreamAlive(label: string) {
  const n = events.length;
  const t0 = Date.now();
  while (events.length === n && Date.now() - t0 < 30_000) await sleep(250);
  assert.ok(events.length > n, `${label}: no new events on the client stream`);
  const pids = new Set(events.map((e) => e.pid));
  assert.equal(pids.size, 1, `${label}: pid changed (${[...pids]}) — process restarted`);
  for (let i = 1; i < events.length; i++)
    assert.ok(events[i].counter >= events[i - 1].counter, `${label}: counter went backwards`);
}

function killAgentOnPort(port: number) {
  const out = execSync(`sudo ss -ltnpH 'sport = :${port}'`).toString();
  const pid = out.match(/pid=(\d+)/)?.[1];
  assert.ok(pid, `no process found on :${port}`);
  execSync(`sudo kill -9 ${pid}`);
}

before(async () => {
  const s = await post("/v1/sandboxes", { region: "worker-a", cpu: 1, memoryMb: 512 });
  assert.ok(s.id, `sandbox create failed: ${JSON.stringify(s)}`);
  sandboxId = s.id;
  await post(`/v1/sandboxes/${sandboxId}/commands`, { command: "python3 /opt/guest/server.py", background: true });
  const { proxyPort } = await post(`/v1/sandboxes/${sandboxId}/ports`, { guestPort: 8080 });

  // One long-lived client connection for the WHOLE suite — it must survive everything.
  stream = net.connect(proxyPort, "127.0.0.1");
  stream.on("error", () => {});
  let buf = "";
  stream.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { events.push(JSON.parse(line)); } catch {}
    }
  });
  await assertStreamAlive("setup");
});

after(() => stream?.destroy());

test("A->B succeeds; repeated request returns the same migration (idempotency)", async () => {
  const m1 = await post(`/v1/sandboxes/${sandboxId}/migrations`, { destination: "worker-b" });
  const m2 = await post(`/v1/sandboxes/${sandboxId}/migrations`, { destination: "worker-b" });
  assert.equal(m1.id, m2.id, "repeated POST spawned a second migration");

  const done = await waitTerminal(m1.id);
  assert.equal(done.phase, "done", done.error);
  assert.equal((await get(`/v1/sandboxes/${sandboxId}`)).region, "worker-b");
  await assertStreamAlive("after A->B");
});

test("B->A under load (completes the A->B->A round trip)", async () => {
  const m = await post(`/v1/sandboxes/${sandboxId}/migrations`, { destination: "worker-a" });
  const done = await waitTerminal(m.id);
  assert.equal(done.phase, "done", done.error);
  assert.equal((await get(`/v1/sandboxes/${sandboxId}`)).region, "worker-a");
  await assertStreamAlive("after B->A");
});

test("interrupted transfer: dest killed mid-migration -> rollback, source resumes", async () => {
  const m = await post(`/v1/sandboxes/${sandboxId}/migrations`, { destination: "worker-b" });
  // Wait until the source is actually paused/working, then kill the destination.
  const t0 = Date.now();
  while (Date.now() - t0 < 20_000) {
    const cur = await get(`/v1/sandboxes/${sandboxId}/migrations/${m.id}`);
    if (!["precheck", "starting"].includes(cur.phase)) break;
    await sleep(50);
  }
  killAgentOnPort(7002);

  const end = await waitTerminal(m.id);
  assert.equal(end.phase, "rolled-back", `expected rollback, got ${end.phase}: ${end.error}`);
  assert.equal((await get(`/v1/sandboxes/${sandboxId}`)).region, "worker-a", "VM must stay on source");
  await assertStreamAlive("after rollback"); // A resumed; client continues
});

test("unavailable destination: fails at precheck, source untouched", async () => {
  // worker-b's agent is dead from the previous test.
  const m = await post(`/v1/sandboxes/${sandboxId}/migrations`, { destination: "worker-b" });
  const end = await waitTerminal(m.id, 30_000);
  assert.equal(end.phase, "failed");
  assert.match(end.error ?? "", /unavailable/);
  assert.equal((await get(`/v1/sandboxes/${sandboxId}`)).region, "worker-a");
  await assertStreamAlive("after failed precheck");
});
