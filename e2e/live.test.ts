import { afterAll, beforeAll, expect, test } from "bun:test";

import type { AppRouterClient } from "@ferry/api/routers/index";
import { $ } from "bun";

import { connect, GUEST_SERVER, openStream, type Received } from "./client";

let api: AppRouterClient;
let sandboxId = "";
let stream: ReturnType<typeof openStream>;
const events: Received[] = [];

async function migrate(destination: string) {
  const started = await api.migrations.start({ sandboxId, destination });
  let final = started;
  for await (const m of await api.migrations.watch({ id: started.id })) final = m;
  return { started, final };
}

async function expectStreamAlive() {
  const seen = events.length;
  const deadline = Date.now() + 30_000;
  while (events.length === seen && Date.now() < deadline) await Bun.sleep(250);
  expect(events.length).toBeGreaterThan(seen);
  expect(new Set(events.map((e) => e.pid)).size).toBe(1);
  events.forEach((e, i) => i && expect(e.counter).toBeGreaterThanOrEqual(events[i - 1]!.counter));
}

beforeAll(async () => {
  api = await connect();
  const sbx = await api.sandboxes.create({ region: "worker-a", cpu: 1, memoryMb: 512 });
  sandboxId = sbx.id;
  await api.sandboxes.exec({ id: sandboxId, command: GUEST_SERVER, background: true });
  const { proxyPort } = await api.sandboxes.expose({ id: sandboxId, guestPort: 8080 });
  stream = openStream(proxyPort, events);
  await expectStreamAlive();
});

afterAll(() => stream?.destroy());

test("A -> B succeeds and a repeated request returns the same migration", async () => {
  const first = await api.migrations.start({ sandboxId, destination: "worker-b" });
  const again = await api.migrations.start({ sandboxId, destination: "worker-b" });
  expect(again.id).toBe(first.id);
  let final = first;
  for await (const m of await api.migrations.watch({ id: first.id })) final = m;
  expect(final.phase).toBe("done");
  expect((await api.sandboxes.get({ id: sandboxId })).region).toBe("worker-b");
  await expectStreamAlive();
});

test("B -> A under load completes the round trip", async () => {
  const { final } = await migrate("worker-a");
  expect(final.phase).toBe("done");
  await expectStreamAlive();
});

test("destination killed mid-transfer rolls back and the source resumes", async () => {
  const started = await api.migrations.start({ sandboxId, destination: "worker-b" });
  for await (const m of await api.migrations.watch({ id: started.id })) {
    if (m.phase === "transferring") {
      await $`sudo fuser -k 7002/tcp`.quiet().nothrow();
    }
    if (["done", "failed", "rolled-back", "cancelled"].includes(m.phase)) {
      expect(m.phase).toBe("rolled-back");
    }
  }
  expect((await api.sandboxes.get({ id: sandboxId })).region).toBe("worker-a");
  await expectStreamAlive();
});

test("unavailable destination fails at precheck and leaves the source untouched", async () => {
  const { final } = await migrate("worker-b");
  expect(final.phase).toBe("failed");
  expect(final.error).toContain("unavailable");
  expect((await api.sandboxes.get({ id: sandboxId })).region).toBe("worker-a");
  await expectStreamAlive();
});
