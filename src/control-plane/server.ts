// Control-plane entry point: serve the Hono app and, in the single-host local
// setup, spawn the two worker agents as children. In a two-host/cloud deploy set
// SPAWN_AGENTS=false and point WORKER_*_URL at the remote agents.
import { spawn } from "node:child_process";
import { serve } from "@hono/node-server";
import { WORKERS, CONTROL_PORT, SPAWN_AGENTS } from "./config.ts";
import { createControlApp } from "./app.ts";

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

serve({ fetch: createControlApp().fetch, port: CONTROL_PORT }, () => {
  console.log(`[control-plane] listening on :${CONTROL_PORT}`);
  if (SPAWN_AGENTS) bootAgents();
  else console.log(`[control-plane] SPAWN_AGENTS=false — using remote agents:`,
    Object.values(WORKERS).map((w) => w.url).join(", "));
});
