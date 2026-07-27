// The node registry. Local default = two agents on one host (spawned by the
// control-plane). For a two-host / two-region deploy, set WORKER_A_URL and
// WORKER_B_URL to the remote agents and SPAWN_AGENTS=false.
const env = process.env;

export interface Worker { name: string; url: string; port: number; }

export const WORKERS: Record<string, Worker> = {
  "worker-a": { name: "worker-a", url: env.WORKER_A_URL ?? "http://127.0.0.1:7001", port: 7001 },
  "worker-b": { name: "worker-b", url: env.WORKER_B_URL ?? "http://127.0.0.1:7002", port: 7002 },
};

// When false, the control-plane does NOT spawn agents (they run on their own
// hosts). Default true for the single-host local demo.
export const SPAWN_AGENTS = env.SPAWN_AGENTS !== "false";

export const CONTROL_PORT = Number(env.CONTROL_PORT ?? 8080);
export const PROXY_PORT_BASE = Number(env.PROXY_PORT_BASE ?? 9100);
