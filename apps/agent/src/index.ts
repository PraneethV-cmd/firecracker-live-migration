import { SandboxId, SnapshotFile } from "@ferry/agent-contract";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { logger } from "hono/logger";

import { ENV } from "./config";
import { router } from "./router";
import { snapshotFile } from "./vm/manager";

const rpc = new RPCHandler(router, { interceptors: [onError((e) => console.error(e))] });

const app = new Hono()
  .use(logger())
  .get("/healthz", (c) => c.text("ok"))
  .use(bearerAuth({ token: ENV.AGENT_TOKEN }))
  .get("/snapshots/:id/:file", (c) => {
    const id = SandboxId.safeParse(c.req.param("id"));
    const file = SnapshotFile.safeParse(c.req.param("file"));
    if (!id.success || !file.success) return c.body(null, 400);
    const p = snapshotFile(id.data, file.data);
    return p ? new Response(Bun.file(p)) : c.body(null, 404);
  })
  .use("/rpc/*", async (c, next) => {
    const { matched, response } = await rpc.handle(c.req.raw, { prefix: "/rpc", context: {} });
    return matched ? c.newResponse(response.body, response) : next();
  });

export default { port: ENV.AGENT_PORT, fetch: app.fetch, idleTimeout: 0 };

console.info(`[agent ${ENV.AGENT_NAME}] listening on :${ENV.AGENT_PORT}`);
