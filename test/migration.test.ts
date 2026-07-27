// Migration state-machine tests. The agent HTTP calls are mocked (global fetch),
// so these run anywhere — no KVM. They cover the three behaviours the brief cares
// about: a successful move, an unavailable destination, and rollback on failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runMigration } from "../src/control-plane/migration.ts";
import { putSandbox, getSandbox, type SandboxRecord } from "../src/control-plane/state.ts";
import type { Migration } from "../src/shared/types.ts";

const realFetch = globalThis.fetch;
type Route = (url: string, method: string) => unknown | "throw" | { __status: number };

function mockFetch(route: Route) {
  globalThis.fetch = (async (input: any, init: any) => {
    const r = route(String(input), (init?.method ?? "GET").toUpperCase());
    if (r === "throw") throw new Error("network down");
    if (r && typeof r === "object" && "__status" in r) return new Response("err", { status: (r as any).__status });
    return new Response(JSON.stringify(r ?? {}), { status: 200, headers: { "content-type": "application/json" } });
  }) as any;
}
const restoreFetch = () => { globalThis.fetch = realFetch; };

function seed(id: string): SandboxRecord {
  const rec: SandboxRecord = {
    id, region: "worker-a", cpu: 1, memoryMb: 128, state: "running",
    ports: [{ guestPort: 8080, proxyPort: 9100 }], hostIp: "172.17.0.2",
    pubHost: "127.0.0.1", pubPort: 20000,
  };
  putSandbox(rec);
  return rec;
}
const mkMig = (id: string, sandboxId: string): Migration => ({
  id, sandboxId, from: "worker-a", to: "worker-b", phase: "precheck",
  bytesTransferred: 0, bytesTotal: 0, startedAt: 0, timings: [],
});
const fakeProxy = () => {
  const targets: string[] = [];
  return { targets, setTarget(h: string, p: number) { targets.push(`${h}:${p}`); } };
};

test("happy path: migrates A->B, repoints proxy, updates region", async () => {
  seed("sbx-h");
  const proxy = fakeProxy();
  mockFetch((url) => {
    if (url.includes("/vms/restore")) return { hostIp: "172.17.64.2", bytes: 100 };
    if (url.endsWith("/snapshot")) return { bytes: 100 };
    if (url.includes("/health")) return { healthy: true };
    if (url.includes("/publish")) return { host: "10.9.9.9", port: 20100 };
    return {}; // ping, resume, delete
  });
  const m = mkMig("mig-h", "sbx-h");
  await runMigration(m, proxy as any);
  restoreFetch();

  assert.equal(m.phase, "done");
  assert.equal(getSandbox("sbx-h")!.region, "worker-b");
  assert.equal(m.bytesTransferred, 100);
  assert.equal(typeof m.pauseMs, "number");
  assert.ok(proxy.targets.includes("10.9.9.9:20100"), "proxy repointed to B");
});

test("dest unavailable: fails at precheck, source untouched", async () => {
  seed("sbx-u");
  const proxy = fakeProxy();
  mockFetch((url) => (url.includes("__ping__") ? "throw" : {}));
  const m = mkMig("mig-u", "sbx-u");
  await runMigration(m, proxy as any);
  restoreFetch();

  assert.equal(m.phase, "failed");
  assert.equal(getSandbox("sbx-u")!.region, "worker-a", "source untouched");
  assert.equal(proxy.targets.length, 0, "proxy never repointed");
});

test("restore fails: rolls back, keeps region A, repoints proxy to A", async () => {
  seed("sbx-r");
  const proxy = fakeProxy();
  mockFetch((url) => {
    if (url.includes("/vms/restore")) return { __status: 500 }; // restore blows up
    if (url.endsWith("/snapshot")) return { bytes: 100 };
    return {}; // ping, resume (rollback), delete (cleanup)
  });
  const m = mkMig("mig-r", "sbx-r");
  await runMigration(m, proxy as any);
  restoreFetch();

  assert.equal(m.phase, "rolled-back");
  assert.equal(getSandbox("sbx-r")!.region, "worker-a", "stayed on source");
  assert.ok(proxy.targets.includes("127.0.0.1:20000"), "proxy repointed back to A");
});
