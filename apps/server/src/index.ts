import { recoverInterruptedMigrations } from "@ferry/api/migration";
import { Proxy } from "@ferry/api/proxy";
import { appRouter } from "@ferry/api/routers/index";
import { migrateDb } from "@ferry/db";
import { sandbox } from "@ferry/db/schema/ferry";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { OpenAPIReferencePlugin } from "@orpc/openapi/plugins";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { isNotNull } from "drizzle-orm";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";

import { auth, db, ENV, runtime } from "./services";

await migrateDb(db);
await recoverInterruptedMigrations(runtime);

for (const sbx of await db.select().from(sandbox).where(isNotNull(sandbox.proxyPort))) {
  if (!sbx.proxyPort) continue;
  const proxy = new Proxy(sbx.proxyPort);
  if (sbx.pubHost && sbx.pubPort) proxy.setTarget(sbx.pubHost, sbx.pubPort);
  await proxy.listen();
  runtime.proxies.set(sbx.id, proxy);
}

const rpcHandler = new RPCHandler(appRouter, {
  interceptors: [onError((error) => console.error(error))],
});
const apiHandler = new OpenAPIHandler(appRouter, {
  plugins: [new OpenAPIReferencePlugin({ schemaConverters: [new ZodToJsonSchemaConverter()] })],
  interceptors: [onError((error) => console.error(error))],
});

const app = new Hono()
  .use(logger())
  .use(
    cors({
      origin: ENV.CORS_ORIGIN,
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization"],
      exposeHeaders: ["set-auth-token"],
      credentials: true,
    }),
  )
  .on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw))
  .get("/", (c) => c.text("OK"))
  .use(async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    const context = { ...runtime, session };

    const rpc = await rpcHandler.handle(c.req.raw, { prefix: "/rpc", context });
    if (rpc.matched) return c.newResponse(rpc.response.body, rpc.response);

    const api = await apiHandler.handle(c.req.raw, { prefix: "/api-reference", context });
    if (api.matched) return c.newResponse(api.response.body, api.response);

    await next();
  });

export default { port: ENV.PORT, fetch: app.fetch, idleTimeout: 0 };
