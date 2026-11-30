import type { InferRouterOutputs, RouterClient } from "@orpc/server";

import { protectedProcedure, publicProcedure } from "../index";
import { migrationsRouter } from "./migrations";
import { sandboxesRouter } from "./sandboxes";

export const appRouter = {
  healthCheck: publicProcedure.handler(() => "OK"),
  regions: protectedProcedure.handler(async ({ context }) =>
    Promise.all(
      [...context.workers.values()].map(async (w) => ({
        name: w.name,
        online: await w.client.ping().then(
          () => true,
          () => false,
        ),
      })),
    ),
  ),
  sandboxes: sandboxesRouter,
  migrations: migrationsRouter,
};

export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;
export type AppRouterOutputs = InferRouterOutputs<typeof appRouter>;
