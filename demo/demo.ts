// Automated demonstration: boot on A, stream from one connection, migrate to B
// WITHOUT reopening that connection, and prove the process moved (boot_id / pid
// / counter stay continuous). Prints the required metrics report.
import net from "node:net";
import fs from "node:fs";
import { FcClient } from "../src/sdk/index.ts";

const CONTROL = "http://127.0.0.1:8080";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Ev { recvAt: number; boot_id: string; pid: number; counter: number; }

// One long-lived client connection to the proxy. It stays open across the whole
// migration; we only observe what arrives on it.
function openStream(port: number, sink: Ev[]): net.Socket {
  const c = net.connect(port, "127.0.0.1");
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); sink.push({ recvAt: Date.now(), ...j }); } catch {}
    }
  });
  c.on("error", () => {}); // proxy reconnects upstream; client socket persists
  return c;
}

async function main() {
  const client = new FcClient(CONTROL);
  const serverSrc = fs.readFileSync(new URL("../guest/server.py", import.meta.url), "utf8");

  console.log("1. create sandbox on worker-a");
  const sandbox = await client.sandboxes.create({ region: "worker-a", cpu: 2, memoryMb: 512 });

  console.log("2. write + start the counter server inside the VM");
  await sandbox.files.write("/opt/demo/server.py", serverSrc);
  await sandbox.commands.run({ command: "python3 /opt/demo/server.py", background: true });
  await sleep(1500);

  console.log("3. expose guest port + open ONE streaming connection");
  const { proxyPort } = await sandbox.ports.expose({ guestPort: 8080 });
  const events: Ev[] = [];
  const stream = openStream(proxyPort, events);

  console.log("4. collect events before migration");
  await sleep(5000);
  const beforeCount = events.length;

  console.log("5. migrate worker-a -> worker-b (same client connection)");
  const migration = await sandbox.migrate({ destination: "worker-b" });
  let pauseMs = 0, bytes = 0, totalMs = 0;
  for await (const p of migration.watch()) {
    console.log(`   ${p.phase}  bytes=${p.bytesTransferred}`);
    pauseMs = p.pauseMs ?? pauseMs;
    bytes = p.bytesTransferred || bytes;
    if (p.finishedAt) totalMs = p.finishedAt - p.startedAt; // whole precheck->done wall time
    if (p.phase === "failed" || p.phase === "rolled-back") throw new Error(`migration ${p.phase}: ${p.error}`);
  }

  console.log("6. continue collecting after migration");
  await sleep(5000);
  stream.destroy();

  report(events, beforeCount, pauseMs, bytes, totalMs);
}

function report(events: Ev[], beforeCount: number, pauseMs: number, bytes: number, totalMs: number) {
  if (events.length < 2) throw new Error("no events captured");
  let longestGap = 0;
  for (let i = 1; i < events.length; i++) longestGap = Math.max(longestGap, events[i].recvAt - events[i - 1].recvAt);

  const afterCount = events.length - beforeCount;
  const bootIds = new Set(events.map((e) => e.boot_id));
  const pids = new Set(events.map((e) => e.pid));
  const counters = events.map((e) => e.counter);
  // Non-decreasing: a restart would RESET the counter (drop to 1); a real
  // migration never goes backwards. One duplicate at the cutover boundary is
  // expected — the proxy's fresh connection re-emits the current value once.
  const nonDecreasing = counters.every((c, i) => i === 0 || c >= counters[i - 1]);
  const maxBefore = Math.max(...counters.slice(0, beforeCount));
  const maxAfter = afterCount > 0 ? Math.max(...counters.slice(beforeCount)) : -1;
  const progressed = maxAfter > maxBefore; // the counter advanced after the move, never reset

  console.log("\n================ MIGRATION REPORT ================");
  console.log(`events before / after : ${beforeCount} / ${afterCount}`);
  console.log(`total migration time  : ${totalMs} ms`);
  console.log(`VM pause time         : ${pauseMs} ms`);
  console.log(`longest event gap     : ${longestGap} ms`);
  console.log(`bytes moved           : ${(bytes / 1e6).toFixed(1)} MB`);
  console.log(`boot_id continuous    : ${bootIds.size === 1 ? "YES" : "NO"} (${[...bootIds].join(", ").slice(0, 24)}…)`);
  console.log(`pid continuous        : ${pids.size === 1 ? "YES" : "NO"} (${[...pids].join(", ")})`);
  console.log(`counter progressed    : ${progressed ? "YES" : "NO"} (max before ${maxBefore} -> max after ${maxAfter})`);
  console.log(`counter non-decreasing: ${nonDecreasing ? "YES" : "NO"} (${counters[0]} … ${counters.at(-1)})`);
  const migrated = afterCount > 0 && bootIds.size === 1 && pids.size === 1 && nonDecreasing && progressed;
  console.log(`\nRESULT: ${migrated ? "REAL MIGRATION - same process moved" : "NOT a live migration - looks like a restart"}`);
  console.log("==================================================");
  process.exit(migrated ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
