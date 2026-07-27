// Worker-agent HTTP API on Hono. Thin: every route delegates to manager.ts.
// This is the internal control-plane <-> agent contract (not the public /v1 API).
import fs from "node:fs";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { statusOf } from "../shared/validate.ts";
import * as vm from "./manager.ts";

export function createAgentApp() {
  const app = new Hono();
  app.onError((err, c) => c.json({ error: err.message }, statusOf(err, 500) as 500));

  app.post("/vms", async (c) => {
    const b = await c.req.json();
    return c.json(await vm.createVm(b.sandboxId, b.cpu, b.memoryMb));
  });

  app.post("/vms/restore", async (c) => {
    const b = await c.req.json();
    return c.json(await vm.restore(b.sandboxId, b.sourceUrl, b.cpu, b.memoryMb));
  });

  // Serve a snapshot file to a peer worker — raw bytes, streamed (no buffering).
  app.get("/vms/:id/snapshot-file", (c) => {
    const p = vm.snapshotFilePath(c.req.param("id"), c.req.query("name") ?? "");
    if (!p) return c.body(null, 400);
    c.header("content-type", "application/octet-stream");
    c.header("content-length", String(fs.statSync(p).size));
    return c.body(Readable.toWeb(fs.createReadStream(p)) as unknown as ReadableStream);
  });

  app.put("/vms/:id/files", async (c) => {
    const b = await c.req.json();
    return c.json(await vm.writeFile(c.req.param("id"), b.path, b.content_b64));
  });
  app.post("/vms/:id/exec", async (c) => {
    const b = await c.req.json();
    return c.json(await vm.exec(c.req.param("id"), b.command, b.background));
  });
  app.post("/vms/:id/pause", async (c) => c.json(await vm.pause(c.req.param("id"))));
  app.post("/vms/:id/resume", async (c) => c.json(await vm.resume(c.req.param("id"))));
  app.post("/vms/:id/snapshot", async (c) => c.json(await vm.snapshot(c.req.param("id"))));
  app.post("/vms/:id/publish", async (c) => {
    const b = await c.req.json();
    return c.json(vm.publish(c.req.param("id"), b.guestPort));
  });
  app.get("/vms/:id/health", async (c) => c.json(await vm.health(c.req.param("id"))));
  app.delete("/vms/:id", async (c) => { await vm.fence(c.req.param("id")); return c.json({ ok: true }); });
  app.get("/vms/:id", (c) => c.json(vm.info(c.req.param("id"))));

  return app;
}
