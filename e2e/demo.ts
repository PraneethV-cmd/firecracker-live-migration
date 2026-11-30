import { connect, GUEST_SERVER, openStream, type Received } from "./client";

const [source = "worker-a", destination = "worker-b"] = process.argv.slice(2);
const api = await connect();

console.info(`1. create sandbox on ${source}`);
const sandbox = await api.sandboxes.create({ region: source, cpu: 2, memoryMb: 512 });

console.info("2. start the counter server inside the VM");
await api.sandboxes.exec({ id: sandbox.id, command: GUEST_SERVER, background: true });
await Bun.sleep(1500);

console.info("3. expose guest port 8080 and open ONE client connection");
const { proxyPort } = await api.sandboxes.expose({ id: sandbox.id, guestPort: 8080 });
const events: Received[] = [];
const stream = openStream(proxyPort, events);
await Bun.sleep(5000);
const before = events.length;

console.info(`4. migrate ${source} -> ${destination} on the same connection`);
const started = await api.migrations.start({ sandboxId: sandbox.id, destination });
let final = started;
for await (const m of await api.migrations.watch({ id: started.id })) {
  console.info(`   ${m.phase.padEnd(13)} bytes=${m.bytesTransferred}`);
  final = m;
}
if (final.phase !== "done") throw new Error(`migration ${final.phase}: ${final.error}`);

console.info("5. keep reading after the migration");
await Bun.sleep(5000);
stream.destroy();

const after = events.length - before;
const gaps = events.slice(1).map((e, i) => e.receivedAt - events[i]!.receivedAt);
const bootIds = new Set(events.map((e) => e.boot_id));
const pids = new Set(events.map((e) => e.pid));
const counters = events.map((e) => e.counter);
const nonDecreasing = counters.every((c, i) => i === 0 || c >= counters[i - 1]!);
const progressed = Math.max(...counters.slice(before)) > Math.max(...counters.slice(0, before));
const live = after > 0 && bootIds.size === 1 && pids.size === 1 && nonDecreasing && progressed;
const yes = (ok: boolean) => (ok ? "YES" : "NO");

console.info(`
================ MIGRATION REPORT ================
events before / after : ${before} / ${after}
VM pause time         : ${final.pauseMs} ms
longest event gap     : ${Math.max(...gaps)} ms
bytes moved           : ${(final.bytesTransferred / 1e6).toFixed(1)} MB
boot_id continuous    : ${yes(bootIds.size === 1)}
pid continuous        : ${yes(pids.size === 1)} (${[...pids].join(", ")})
counter progressed    : ${yes(progressed)} (${counters[0]} … ${counters.at(-1)})

RESULT: ${live ? "REAL MIGRATION - same process moved" : "NOT a live migration - looks like a restart"}
==================================================`);
process.exit(live ? 0 : 1);
