import "varlock/auto-load";

import type { Runtime } from "@ferry/api/context";
import { createAgentClient } from "@ferry/agent-contract";
import { createAuth } from "@ferry/auth";
import { createDb } from "@ferry/db";

import { ENV } from "./env.generated";

export { ENV };

const workers = new Map(
  ENV.WORKERS.split(",").map((entry) => {
    const [name = "", url = ""] = entry.trim().split("=");
    return [name, { name, url, client: createAgentClient(url, ENV.AGENT_TOKEN) }] as const;
  }),
);

export const db = createDb(ENV);
export const auth = createAuth(ENV, db);

export const runtime: Runtime = {
  db,
  workers,
  proxies: new Map(),
  proxyPortBase: ENV.PROXY_PORT_BASE,
  faultInjection: ENV.ENABLE_FAULT_INJECTION,
};
