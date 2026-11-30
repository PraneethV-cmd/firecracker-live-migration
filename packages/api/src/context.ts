import type { AgentClient } from "@ferry/agent-contract";
import type { Session } from "@ferry/auth";
import type { Database } from "@ferry/db";

import type { Proxy } from "./proxy";

export type Worker = { name: string; url: string; client: AgentClient };

export type Runtime = {
  db: Database;
  workers: Map<string, Worker>;
  proxies: Map<string, Proxy>;
  proxyPortBase: number;
  faultInjection: boolean;
};

export type Context = Runtime & { session: Session | null };
