import { afterAll, beforeAll, expect, test } from "bun:test";

import { agentContract } from "@ferry/agent-contract";
import { createDb, migrateDb } from "@ferry/db";
import { user } from "@ferry/db/schema/auth";
import { migration, sandbox } from "@ferry/db/schema/ferry";
import { createRouterClient, implement, ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";

import type { Runtime, Worker } from "./context";
import { runMigration } from "./migration";
import { Proxy } from "./proxy";

const db = createDb({
  DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://postgres:password@localhost:5432/ferry",
});
const userId = `test-${crypto.randomUUID()}`;

type Calls = string[];

function fakeWorker(
  name: string,
  calls: Calls,
  fail: Partial<Record<string, boolean>> = {},
): Worker {
  const os = implement(agentContract);
  const step = (op: string) => {
    calls.push(`${name}.${op}`);
    if (fail[op]) throw new ORPCError("INTERNAL_SERVER_ERROR", { message: `${op} failed` });
  };
  const ok = { ok: true } as const;
  const router = os.router({
    ping: os.ping.handler(() => (step("ping"), { name })),
    vms: {
      create: os.vms.create.handler(() => (step("create"), { hostIp: "172.17.0.2" })),
      restore: os.vms.restore.handler(
        () => (step("restore"), { hostIp: "172.17.64.2", bytes: 100 }),
      ),
      writeFile: os.vms.writeFile.handler(() => (step("writeFile"), ok)),
      exec: os.vms.exec.handler(() => (step("exec"), { ok: true })),
      pause: os.vms.pause.handler(() => (step("pause"), ok)),
      resume: os.vms.resume.handler(() => (step("resume"), ok)),
      snapshot: os.vms.snapshot.handler(() => (step("snapshot"), { bytes: 100 })),
      publish: os.vms.publish.handler(
        () => (step("publish"), { host: `${name}.host`, port: 20100 }),
      ),
      health: os.vms.health.handler(() => (step("health"), { healthy: true })),
      fence: os.vms.fence.handler(() => (step("fence"), ok)),
    },
  });
  return { name, url: `http://${name}`, client: createRouterClient(router) };
}

async function setup(calls: Calls, dstFail: Partial<Record<string, boolean>> = {}) {
  const id = `sbx-${crypto.randomUUID().slice(0, 8)}`;
  const [sbx] = await db
    .insert(sandbox)
    .values({
      id,
      userId,
      region: "a",
      cpu: 1,
      memoryMb: 128,
      hostIp: "172.17.0.2",
      guestPort: 8080,
      pubHost: "a.host",
      pubPort: 20000,
    })
    .returning();
  const [m] = await db
    .insert(migration)
    .values({ id: `mig-${id}`, sandboxId: id, from: "a", to: "b" })
    .returning();
  const proxy = new Proxy(0);
  const targets: string[] = [];
  proxy.setTarget = (host, port) => void targets.push(`${host}:${port}`);
  const rt: Runtime = {
    db,
    workers: new Map(),
    proxies: new Map([[id, proxy]]),
    proxyPortBase: 9100,
    faultInjection: true,
  };
  return {
    rt,
    sbx: sbx!,
    m: m!,
    targets,
    src: fakeWorker("a", calls),
    dst: fakeWorker("b", calls, dstFail),
  };
}

const reload = async (id: string) => {
  const [m] = await db.select().from(migration).where(eq(migration.id, id));
  const [s] = await db.select().from(sandbox).where(eq(sandbox.id, m!.sandboxId));
  return { m: m!, s: s! };
};

beforeAll(async () => {
  await migrateDb(db);
  await db.insert(user).values({ id: userId, name: "test", email: `${userId}@ferry.test` });
});

afterAll(async () => {
  await db.delete(user).where(eq(user.id, userId));
});

test("happy path: moves the VM, repoints the proxy, fences the source last", async () => {
  const calls: Calls = [];
  const { rt, sbx, m, targets, src, dst } = await setup(calls);
  await runMigration(rt, m, sbx, src, dst);

  const after = await reload(m.id);
  expect(after.m.phase).toBe("done");
  expect(after.m.bytesTransferred).toBe(100);
  expect(after.m.pauseMs).toBeNumber();
  expect(after.s.region).toBe("b");
  expect(targets).toEqual(["b.host:20100"]);
  expect(calls.at(-1)).toBe("a.fence");
  expect(after.m.timings.map((t) => t.phase)).toEqual([
    "precheck",
    "snapshotting",
    "transferring",
    "resuming",
    "health",
    "cutover",
    "fencing",
  ]);
});

test("unreachable destination fails at precheck and never touches the source", async () => {
  const calls: Calls = [];
  const { rt, sbx, m, targets, src, dst } = await setup(calls, { ping: true });
  await runMigration(rt, m, sbx, src, dst);

  const after = await reload(m.id);
  expect(after.m.phase).toBe("failed");
  expect(after.m.error).toContain("unavailable");
  expect(after.s.region).toBe("a");
  expect(calls.filter((c) => c.startsWith("a."))).toEqual([]);
  expect(targets).toEqual([]);
});

test("restore failure rolls back: source resumed, destination fenced, proxy stays on A", async () => {
  const calls: Calls = [];
  const { rt, sbx, m, targets, src, dst } = await setup(calls, { restore: true });
  await runMigration(rt, m, sbx, src, dst);

  const after = await reload(m.id);
  expect(after.m.phase).toBe("rolled-back");
  expect(after.s.region).toBe("a");
  expect(calls).toContain("a.resume");
  expect(calls).toContain("b.fence");
  expect(calls).not.toContain("a.fence");
  expect(targets).toEqual(["a.host:20000"]);
});

test("a second active migration for the same sandbox is rejected by the database", async () => {
  const { m } = await setup([]);
  const dup = await db
    .insert(migration)
    .values({ id: `${m.id}-dup`, sandboxId: m.sandboxId, from: "a", to: "b" })
    .onConflictDoNothing()
    .returning();
  expect(dup).toEqual([]);
});
