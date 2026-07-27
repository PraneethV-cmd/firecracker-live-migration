// Control plane: the public /v1 API + it boots the two worker agents and owns
// the client-facing proxies. Migrations are driven here; the worker agents do
// the Firecracker work.
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { jsonFetch, sleep } from "../shared/http.ts";
import { str, num, bool, HttpError, statusOf } from "../shared/validate.ts";
import { WORKERS, CONTROL_PORT, PROXY_PORT_BASE, SPAWN_AGENTS } from "./config.ts";
import {
  newId, putSandbox, getSandbox, listSandboxes, putMigration, getMigration,
  listMigrations, existingMigration, claimMigration, type SandboxRecord,
} from "./state.ts";
import { Proxy } from "./proxy.ts";
import { runMigration, cancelMigration } from "./migration.ts";
import type { Migration } from "../shared/types.ts";

const proxies = new Map<string, Proxy>(); // sandboxId -> its client-facing proxy
let nextProxyPort = PROXY_PORT_BASE;

function bootAgents() {
  Object.values(WORKERS).forEach((w, index) => {
    const child = spawn("node", ["--import", "tsx", "src/worker-agent/agent.ts"], {
      // AGENT_INDEX gives each worker a distinct netns/veth/subnet block on the shared host.
      env: { ...process.env, AGENT_NAME: w.name, AGENT_PORT: String(w.port), AGENT_INDEX: String(index) },
      stdio: "inherit",
    });
    child.on("exit", (c) => console.log(`[agent ${w.name}] exited ${c}`));
  });
}

type Handler = (m: RegExpMatchArray, body: any) => Promise<{ status?: number; body: unknown }>;
const routes: [string, RegExp, Handler][] = [
  // create + boot a Firecracker VM on a region
  ["POST", /^\/v1\/sandboxes$/, async (_m, b) => {
    const region = str(b, "region"), cpu = num(b, "cpu"), memoryMb = num(b, "memoryMb");
    const w = WORKERS[region];
    if (!w) throw new HttpError(400, `unknown region ${region}`);
    const id = newId("sbx");
    const info = await jsonFetch<{ hostIp: string }>(`${w.url}/vms`, {
      method: "POST",
      body: JSON.stringify({ sandboxId: id, cpu, memoryMb }),
    });
    const rec: SandboxRecord = {
      id, region, cpu, memoryMb,
      state: "running", ports: [], hostIp: info.hostIp,
    };
    putSandbox(rec);
    return { body: publicSandbox(rec) };
  }],

  ["PUT", /^\/v1\/sandboxes\/([^/]+)\/files$/, async (m, b) => {
    const s = mustSandbox(m[1]);
    const path = str(b, "path"), content = str(b, "content");
    const content_b64 = Buffer.from(content, "utf8").toString("base64");
    await jsonFetch(`${WORKERS[s.region].url}/vms/${s.id}/files`, {
      method: "PUT", body: JSON.stringify({ path, content_b64 }),
    });
    return { body: { ok: true, path } };
  }],

  ["POST", /^\/v1\/sandboxes\/([^/]+)\/commands$/, async (m, b) => {
    const s = mustSandbox(m[1]);
    const command = str(b, "command"), background = bool(b, "background");
    const out = await jsonFetch(`${WORKERS[s.region].url}/vms/${s.id}/exec`, {
      method: "POST", body: JSON.stringify({ command, background }),
    });
    return { body: out };
  }],

  // expose a guest port behind a stable proxy port
  ["POST", /^\/v1\/sandboxes\/([^/]+)\/ports$/, async (m, b) => {
    const s = mustSandbox(m[1]);
    const guestPort = num(b, "guestPort");
    const proxyPort = nextProxyPort++;
    const proxy = new Proxy(proxyPort);
    // Publish the guest port on the worker's routable address, then aim the proxy there.
    const pub = await jsonFetch<{ host: string; port: number }>(
      `${WORKERS[s.region].url}/vms/${s.id}/publish`,
      { method: "POST", body: JSON.stringify({ guestPort }) },
    );
    s.pubHost = pub.host; s.pubPort = pub.port;
    proxy.setTarget(pub.host, pub.port);
    await proxy.start();
    proxies.set(s.id, proxy);
    s.ports.push({ guestPort, proxyPort });
    return { body: { guestPort, proxyPort } };
  }],

  // pause / resume the running VM (the primitive migration is built on).
  ["POST", /^\/v1\/sandboxes\/([^/]+)\/pause$/, async (m) => {
    const s = mustSandbox(m[1]);
    await jsonFetch(`${WORKERS[s.region].url}/vms/${s.id}/pause`, { method: "POST" });
    s.state = "paused";
    return { body: publicSandbox(s) };
  }],
  ["POST", /^\/v1\/sandboxes\/([^/]+)\/resume$/, async (m) => {
    const s = mustSandbox(m[1]);
    await jsonFetch(`${WORKERS[s.region].url}/vms/${s.id}/resume`, { method: "POST" });
    s.state = "running";
    return { body: publicSandbox(s) };
  }],

  // reset: destroy the VM and cold-boot a fresh one in place. New Firecracker
  // process => new boot_id + new pid, and the rootfs is re-cloned so the counter
  // starts at 0. The opposite of migration — proves restart != migrate.
  ["POST", /^\/v1\/sandboxes\/([^/]+)\/reset$/, async (m) => {
    const s = mustSandbox(m[1]);
    const url = WORKERS[s.region].url;
    await jsonFetch(`${url}/vms/${s.id}`, { method: "DELETE" }).catch(() => {}); // fence current
    const info = await jsonFetch<{ hostIp: string }>(`${url}/vms`, {
      method: "POST", body: JSON.stringify({ sandboxId: s.id, cpu: s.cpu, memoryMb: s.memoryMb }),
    });
    s.hostIp = info.hostIp;
    await jsonFetch(`${url}/vms/${s.id}/exec`, {
      method: "POST", body: JSON.stringify({ command: "python3 /opt/guest/server.py", background: true }),
    });
    const port = s.ports[0];
    if (port) { // re-publish the fresh VM and repoint the proxy at it
      const pub = await jsonFetch<{ host: string; port: number }>(
        `${url}/vms/${s.id}/publish`, { method: "POST", body: JSON.stringify({ guestPort: port.guestPort }) },
      );
      s.pubHost = pub.host; s.pubPort = pub.port;
      proxies.get(s.id)?.setTarget(pub.host, pub.port);
    }
    return { body: publicSandbox(s) };
  }],

  // start a migration (idempotent per sandbox+destination)
  ["POST", /^\/v1\/sandboxes\/([^/]+)\/migrations$/, async (m, b) => {
    const s = mustSandbox(m[1]);
    const dest = str(b, "destination");
    if (!WORKERS[dest]) throw new HttpError(400, `unknown destination ${dest}`);
    const fault = typeof b.fault === "string" ? b.fault : undefined; // demo fault injection
    const existing = existingMigration(s.id, dest);
    if (existing) return { body: publicMigration(existing) }; // idempotency

    const mig: Migration = {
      id: newId("mig"), sandboxId: s.id, from: s.region, to: dest,
      phase: "precheck", bytesTransferred: 0, bytesTotal: 0, startedAt: Date.now(), timings: [],
    };
    putMigration(mig);
    claimMigration(s.id, dest, mig.id);
    const proxy = proxies.get(s.id) ?? new Proxy(0); // stub if nothing exposed
    void runMigration(mig, proxy, fault); // async; client polls progress
    return { status: 202, body: publicMigration(mig) };
  }],

  ["POST", /^\/v1\/sandboxes\/([^/]+)\/migrations\/([^/]+)\/cancel$/, async (m) => {
    const ok = cancelMigration(m[2]);
    return { status: ok ? 202 : 409, body: { ok, note: ok ? "abort signalled" : "migration not in-flight" } };
  }],
  ["GET", /^\/v1\/sandboxes\/([^/]+)\/migrations\/([^/]+)$/, async (m) => {
    const mig = getMigration(m[2]);
    if (!mig) return { status: 404, body: { error: "no such migration" } };
    return { body: publicMigration(mig) };
  }],

  ["GET", /^\/v1\/migrations$/, async () => ({ body: listMigrations().map(publicMigration) })],
  ["GET", /^\/v1\/sandboxes$/, async () => ({ body: listSandboxes().map(publicSandbox) })],
  ["GET", /^\/v1\/sandboxes\/([^/]+)$/, async (m) => ({ body: publicSandbox(mustSandbox(m[1])) })],
];

function mustSandbox(id: string): SandboxRecord {
  const s = getSandbox(id);
  if (!s) throw new HttpError(404, `no such sandbox ${id}`);
  return s;
}
const publicSandbox = (s: SandboxRecord) => ({
  id: s.id, region: s.region, cpu: s.cpu, memoryMb: s.memoryMb, state: s.state, ports: s.ports,
});
const publicMigration = (m: Migration) => ({ ...m });

// Browser-facing live stream: the server taps the VM's current published address
// and re-emits each JSON line as an SSE event, reconnecting across cutover (a
// browser can't read the raw TCP proxy). This is what powers the dashboard's log.
function sseEvents(id: string, res: http.ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive" });
  let closed = false;
  res.on("close", () => { closed = true; });
  (async () => {
    while (!closed) {
      const s = getSandbox(id);
      if (!s?.pubHost || !s?.pubPort) { await sleep(500); continue; }
      const host = s.pubHost, port = s.pubPort;
      const up = net.connect(port, host);
      up.on("error", () => {});
      let buf = "";
      up.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line.trim() && !closed) res.write(`data: ${line}\n\n`);
        }
      });
      // If the VM moves (pubHost/pubPort change at cutover), drop this upstream so
      // we reconnect to the new node — a SIGKILL'd source sends no FIN.
      const watch = setInterval(() => {
        const cur = getSandbox(id);
        if (!cur || cur.pubHost !== host || cur.pubPort !== port) up.destroy();
      }, 500);
      await new Promise<void>((r) => { up.on("close", () => r()); up.on("error", () => r()); });
      clearInterval(watch);
      if (!closed) await sleep(300);
    }
  })();
}

http.createServer((req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  res.setHeader("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  const sse = (req.url ?? "").match(/^\/v1\/sandboxes\/([^/?]+)\/events/);
  if (req.method === "GET" && sse) return sseEvents(sse[1], res);

  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const url = (req.url ?? "").split("?")[0];
    for (const [method, re, handler] of routes) {
      const mm = url.match(re);
      if (req.method === method && mm) {
        try {
          const { status = 200, body: out } = await handler(mm, body ? JSON.parse(body) : {});
          res.writeHead(status, { "content-type": "application/json" });
          return res.end(JSON.stringify(out));
        } catch (e: any) {
          res.writeHead(statusOf(e, 400), { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: String(e?.message ?? e) }));
        }
      }
    }
    res.writeHead(404); res.end();
  });
}).listen(CONTROL_PORT, () => {
  console.log(`[control-plane] listening on :${CONTROL_PORT}`);
  if (SPAWN_AGENTS) bootAgents();             // local: run agents as children
  else console.log(`[control-plane] SPAWN_AGENTS=false — using remote agents:`,
    Object.values(WORKERS).map((w) => w.url).join(", "));
});
