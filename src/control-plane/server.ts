// Control plane: the public /v1 API + it boots the two worker agents and owns
// the client-facing proxies. Migrations are driven here; the worker agents do
// the Firecracker work.
import http from "node:http";
import { spawn } from "node:child_process";
import { jsonFetch } from "../shared/http.ts";
import { str, num, bool, HttpError, statusOf } from "../shared/validate.ts";
import { WORKERS, CONTROL_PORT, PROXY_PORT_BASE, SPAWN_AGENTS } from "./config.ts";
import {
  newId, putSandbox, getSandbox, putMigration, getMigration,
  existingMigration, claimMigration, type SandboxRecord,
} from "./state.ts";
import { Proxy } from "./proxy.ts";
import { runMigration } from "./migration.ts";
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

  // start a migration (idempotent per sandbox+destination)
  ["POST", /^\/v1\/sandboxes\/([^/]+)\/migrations$/, async (m, b) => {
    const s = mustSandbox(m[1]);
    const dest = str(b, "destination");
    if (!WORKERS[dest]) throw new HttpError(400, `unknown destination ${dest}`);
    const existing = existingMigration(s.id, dest);
    if (existing) return { body: publicMigration(existing) }; // idempotency

    const mig: Migration = {
      id: newId("mig"), sandboxId: s.id, from: s.region, to: dest,
      phase: "precheck", bytesTransferred: 0, bytesTotal: 0, startedAt: Date.now(),
    };
    putMigration(mig);
    claimMigration(s.id, dest, mig.id);
    const proxy = proxies.get(s.id) ?? new Proxy(0); // stub if nothing exposed
    void runMigration(mig, proxy); // async; client polls progress
    return { status: 202, body: publicMigration(mig) };
  }],

  ["GET", /^\/v1\/sandboxes\/([^/]+)\/migrations\/([^/]+)$/, async (m) => {
    const mig = getMigration(m[2]);
    if (!mig) return { status: 404, body: { error: "no such migration" } };
    return { body: publicMigration(mig) };
  }],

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

http.createServer((req, res) => {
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
