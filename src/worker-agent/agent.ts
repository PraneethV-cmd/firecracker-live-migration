// Worker agent entry point: one per node. Owns the Firecracker processes,
// netns/TAPs and working dirs for its VMs (see manager.ts). Symmetric — can be a
// migration source or destination.
import { serve } from "@hono/node-server";
import { createAgentApp } from "./app.ts";
import { NAME, PORT } from "./manager.ts";

serve({ fetch: createAgentApp().fetch, port: PORT }, () =>
  console.log(`[agent ${NAME}] listening on :${PORT}`),
);
