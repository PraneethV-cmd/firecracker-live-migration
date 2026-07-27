// Control-plane HTTP API (Hono). The public /v1 surface: create/manage sandboxes
// and drive migrations. Request bodies are validated by zod; domain errors map to
// status codes via onError; the live event stream uses SSE. Exported as a factory
// so it can be unit-tested with app.request() (no live server).
import net from "node:net";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { zValidator } from "@hono/zod-validator";
import { jsonFetch } from "../shared/http.ts";
import { HttpError, statusOf } from "../shared/validate.ts";
import * as S from "../shared/schemas.ts";
import { WORKERS, PROXY_PORT_BASE } from "./config.ts";
import {
  newId, putSandbox, getSandbox, listSandboxes, putMigration, getMigration,
  listMigrations, existingMigration, claimMigration, type SandboxRecord,
} from "./state.ts";
import { Proxy } from "./proxy.ts";
import { runMigration, cancelMigration } from "./migration.ts";
import type { Migration } from "../shared/types.ts";

const proxies = new Map<string, Proxy>(); // sandboxId -> its client-facing proxy
let nextProxyPort = PROXY_PORT_BASE;

function mustSandbox(id: string): SandboxRecord {
  const s = getSandbox(id);
  if (!s) throw new HttpError(404, `no such sandbox ${id}`);
  return s;
}
const publicSandbox = (s: SandboxRecord) => ({
  id: s.id, region: s.region, cpu: s.cpu, memoryMb: s.memoryMb, state: s.state, ports: s.ports,
});
const publicMigration = (m: Migration) => ({ ...m });
const agent = (region: string) => WORKERS[region].url;

export function createControlApp() {
  const app = new Hono();
  app.use("*", cors()); // the browser dashboard is a separate origin
  app.onError((err, c) => c.json({ error: err.message }, statusOf(err, 500) as 500));

  // create + boot a Firecracker VM on a region
  app.post("/v1/sandboxes", zValidator("json", S.CreateSandbox), async (c) => {
    const { region, cpu, memoryMb } = c.req.valid("json");
    if (!WORKERS[region]) throw new HttpError(400, `unknown region ${region}`);
    const id = newId("sbx");
    const info = await jsonFetch<{ hostIp: string }>(`${agent(region)}/vms`, {
      method: "POST", body: JSON.stringify({ sandboxId: id, cpu, memoryMb }),
    });
    const rec: SandboxRecord = { id, region, cpu, memoryMb, state: "running", ports: [], hostIp: info.hostIp };
    putSandbox(rec);
    return c.json(publicSandbox(rec));
  });

  app.put("/v1/sandboxes/:id/files", zValidator("json", S.WriteFile), async (c) => {
    const s = mustSandbox(c.req.param("id"));
    const { path, content } = c.req.valid("json");
    const content_b64 = Buffer.from(content, "utf8").toString("base64");
    await jsonFetch(`${agent(s.region)}/vms/${s.id}/files`, {
      method: "PUT", body: JSON.stringify({ path, content_b64 }),
    });
    return c.json({ ok: true, path });
  });

  app.post("/v1/sandboxes/:id/commands", zValidator("json", S.RunCommand), async (c) => {
    const s = mustSandbox(c.req.param("id"));
    const { command, background } = c.req.valid("json");
    const out = await jsonFetch(`${agent(s.region)}/vms/${s.id}/exec`, {
      method: "POST", body: JSON.stringify({ command, background }),
    });
    return c.json(out as object);
  });

  // expose a guest port behind a stable proxy port
  app.post("/v1/sandboxes/:id/ports", zValidator("json", S.ExposePort), async (c) => {
    const s = mustSandbox(c.req.param("id"));
    const { guestPort } = c.req.valid("json");
    const proxyPort = nextProxyPort++;
    const proxy = new Proxy(proxyPort);
    const pub = await jsonFetch<{ host: string; port: number }>(
      `${agent(s.region)}/vms/${s.id}/publish`, { method: "POST", body: JSON.stringify({ guestPort }) },
    );
    s.pubHost = pub.host; s.pubPort = pub.port;
    proxy.setTarget(pub.host, pub.port);
    await proxy.start();
    proxies.set(s.id, proxy);
    s.ports.push({ guestPort, proxyPort });
    return c.json({ guestPort, proxyPort });
  });

  // pause / resume — the primitive migration is built on
  app.post("/v1/sandboxes/:id/pause", async (c) => {
    const s = mustSandbox(c.req.param("id"));
    await jsonFetch(`${agent(s.region)}/vms/${s.id}/pause`, { method: "POST" });
    s.state = "paused";
    return c.json(publicSandbox(s));
  });
  app.post("/v1/sandboxes/:id/resume", async (c) => {
    const s = mustSandbox(c.req.param("id"));
    await jsonFetch(`${agent(s.region)}/vms/${s.id}/resume`, { method: "POST" });
    s.state = "running";
    return c.json(publicSandbox(s));
  });

  // reset: fence the VM and cold-boot a fresh one in place (new boot_id, counter
  // back to 0, disk wiped) — the opposite of migration.
  app.post("/v1/sandboxes/:id/reset", async (c) => {
    const s = mustSandbox(c.req.param("id"));
    const url = agent(s.region);
    await jsonFetch(`${url}/vms/${s.id}`, { method: "DELETE" }).catch(() => {});
    const info = await jsonFetch<{ hostIp: string }>(`${url}/vms`, {
      method: "POST", body: JSON.stringify({ sandboxId: s.id, cpu: s.cpu, memoryMb: s.memoryMb }),
    });
    s.hostIp = info.hostIp;
    await jsonFetch(`${url}/vms/${s.id}/exec`, {
      method: "POST", body: JSON.stringify({ command: "python3 /opt/guest/server.py", background: true }),
    });
    const port = s.ports[0];
    if (port) {
      const pub = await jsonFetch<{ host: string; port: number }>(
        `${url}/vms/${s.id}/publish`, { method: "POST", body: JSON.stringify({ guestPort: port.guestPort }) },
      );
      s.pubHost = pub.host; s.pubPort = pub.port;
      proxies.get(s.id)?.setTarget(pub.host, pub.port);
    }
    return c.json(publicSandbox(s));
  });

  // start a migration (idempotent per sandbox+destination)
  app.post("/v1/sandboxes/:id/migrations", zValidator("json", S.StartMigration), async (c) => {
    const s = mustSandbox(c.req.param("id"));
    const { destination, fault } = c.req.valid("json");
    if (!WORKERS[destination]) throw new HttpError(400, `unknown destination ${destination}`);
    const existing = existingMigration(s.id, destination);
    if (existing) return c.json(publicMigration(existing)); // idempotency

    const mig: Migration = {
      id: newId("mig"), sandboxId: s.id, from: s.region, to: destination,
      phase: "precheck", bytesTransferred: 0, bytesTotal: 0, startedAt: Date.now(), timings: [],
    };
    putMigration(mig);
    claimMigration(s.id, destination, mig.id);
    const proxy = proxies.get(s.id) ?? new Proxy(0); // stub if nothing exposed
    void runMigration(mig, proxy, fault); // async; client polls progress
    return c.json(publicMigration(mig), 202);
  });

  app.post("/v1/sandboxes/:id/migrations/:mid/cancel", (c) => {
    const ok = cancelMigration(c.req.param("mid"));
    return c.json({ ok, note: ok ? "abort signalled" : "migration not in-flight" }, ok ? 202 : 409);
  });

  app.get("/v1/sandboxes/:id/migrations/:mid", (c) => {
    const mig = getMigration(c.req.param("mid"));
    if (!mig) return c.json({ error: "no such migration" }, 404);
    return c.json(publicMigration(mig));
  });

  // live guest stream: tap the VM's current published address and re-emit each
  // JSON line as SSE, reconnecting across cutover (a browser can't read the raw
  // TCP proxy). Powers the dashboard's log.
  app.get("/v1/sandboxes/:id/events", (c) => {
    const id = c.req.param("id");
    return streamSSE(c, async (stream) => {
      while (!stream.aborted) {
        const s = getSandbox(id);
        if (!s?.pubHost || !s?.pubPort) { await stream.sleep(500); continue; }
        const host = s.pubHost, port = s.pubPort;
        const up = net.connect(port, host);
        up.on("error", () => {});
        let buf = "";
        up.on("data", (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            if (line.trim()) void stream.writeSSE({ data: line }).catch(() => {});
          }
        });
        // Redial when the VM moves (pubHost/pubPort change at cutover) — a
        // SIGKILL'd source sends no FIN, so we drop the socket ourselves.
        const watch = setInterval(() => {
          const cur = getSandbox(id);
          if (!cur || cur.pubHost !== host || cur.pubPort !== port) up.destroy();
        }, 500);
        stream.onAbort(() => { up.destroy(); });
        await new Promise<void>((r) => { up.on("close", () => r()); up.on("error", () => r()); });
        clearInterval(watch);
        if (!stream.aborted) await stream.sleep(300);
      }
    });
  });

  app.get("/v1/migrations", (c) => c.json(listMigrations().map(publicMigration)));
  app.get("/v1/sandboxes", (c) => c.json(listSandboxes().map(publicSandbox)));
  app.get("/v1/sandboxes/:id", (c) => c.json(publicSandbox(mustSandbox(c.req.param("id")))));

  return app;
}
