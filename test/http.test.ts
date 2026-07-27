// HTTP-layer tests for the control-plane Hono app — run anywhere (no KVM). Uses
// app.request() (Hono's built-in test client) with the worker-agent stubbed via
// global fetch. Covers zod validation, 404s, idempotency, and list endpoints.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createControlApp } from "../src/control-plane/app.ts";

const app = createControlApp();
const J = { "content-type": "application/json" };
const body = (o: unknown) => JSON.stringify(o);
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: J });

const realFetch = globalThis.fetch;
before(() => {
  // Stub the agent HTTP calls the handlers make (jsonFetch -> global fetch).
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith("/vms")) return json({ hostIp: "172.17.0.2" });
    return json({}); // ping / snapshot / etc. for the async migration
  }) as any;
});
after(() => { globalThis.fetch = realFetch; });

test("POST /v1/sandboxes rejects an invalid body with 400 (zod)", async () => {
  const res = await app.request("/v1/sandboxes", { method: "POST", headers: J, body: body({ region: "worker-a" }) });
  assert.equal(res.status, 400); // missing cpu / memoryMb
});

test("GET a missing sandbox returns 404", async () => {
  const res = await app.request("/v1/sandboxes/does-not-exist");
  assert.equal(res.status, 404);
});

test("unknown region returns 400", async () => {
  const res = await app.request("/v1/sandboxes", { method: "POST", headers: J, body: body({ region: "mars", cpu: 1, memoryMb: 128 }) });
  assert.equal(res.status, 400);
});

test("create -> migrate is idempotent (repeat returns same migration id)", async () => {
  const created = await app.request("/v1/sandboxes", { method: "POST", headers: J, body: body({ region: "worker-a", cpu: 1, memoryMb: 128 }) });
  assert.equal(created.status, 200);
  const { id } = await created.json();

  const m1 = await app.request(`/v1/sandboxes/${id}/migrations`, { method: "POST", headers: J, body: body({ destination: "worker-b" }) });
  assert.equal(m1.status, 202);
  const m2 = await app.request(`/v1/sandboxes/${id}/migrations`, { method: "POST", headers: J, body: body({ destination: "worker-b" }) });
  assert.equal((await m1.json()).id, (await m2.json()).id);
});

test("list endpoints return arrays", async () => {
  assert.ok(Array.isArray(await (await app.request("/v1/sandboxes")).json()));
  assert.ok(Array.isArray(await (await app.request("/v1/migrations")).json()));
});
