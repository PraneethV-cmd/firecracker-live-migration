import { migration, TERMINAL_PHASES, type Migration } from "@ferry/db/schema/ferry";
import { eventIterator, ORPCError } from "@orpc/server";
import { and, desc, eq, notInArray } from "drizzle-orm";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure } from "../index";
import { cancelMigration, runMigration } from "../migration";
import { ownedSandbox, workerFor } from "./sandboxes";

const ById = z.object({ id: z.string().min(1) });

async function ownedMigration(ctx: Context & { session: { user: { id: string } } }, id: string) {
  const [row] = await ctx.db.select().from(migration).where(eq(migration.id, id));
  if (!row) throw new ORPCError("NOT_FOUND", { message: `no such migration ${id}` });
  await ownedSandbox(ctx, row.sandboxId);
  return row;
}

const activeMigration = async (ctx: Context, sandboxId: string) =>
  (
    await ctx.db
      .select()
      .from(migration)
      .where(
        and(eq(migration.sandboxId, sandboxId), notInArray(migration.phase, [...TERMINAL_PHASES])),
      )
  )[0];

const isTerminal = (m: Migration) => (TERMINAL_PHASES as readonly string[]).includes(m.phase);

export const migrationsRouter = {
  start: protectedProcedure
    .input(
      z.object({
        sandboxId: z.string().min(1),
        destination: z.string().min(1),
        fault: z.enum(["restore"]).optional(),
      }),
    )
    .handler(async ({ context, input }) => {
      const sbx = await ownedSandbox(context, input.sandboxId);
      const src = workerFor(context, sbx.region);
      const dst = workerFor(context, input.destination);
      if (input.fault && !context.faultInjection) {
        throw new ORPCError("FORBIDDEN", { message: "fault injection is disabled" });
      }

      const [created] = await context.db
        .insert(migration)
        .values({
          id: `mig-${crypto.randomUUID().slice(0, 8)}`,
          sandboxId: sbx.id,
          from: src.name,
          to: dst.name,
        })
        .onConflictDoNothing()
        .returning();
      if (created) {
        void runMigration(context, created, sbx, src, dst, input.fault);
        return created;
      }
      const active = await activeMigration(context, sbx.id);
      if (active?.to === dst.name) return active;
      throw new ORPCError("CONFLICT", { message: `already migrating to ${active?.to}` });
    }),

  get: protectedProcedure
    .input(ById)
    .handler(({ context, input }) => ownedMigration(context, input.id)),

  list: protectedProcedure
    .input(z.object({ sandboxId: z.string().min(1) }))
    .handler(async ({ context, input }) => {
      await ownedSandbox(context, input.sandboxId);
      return context.db
        .select()
        .from(migration)
        .where(eq(migration.sandboxId, input.sandboxId))
        .orderBy(desc(migration.startedAt))
        .limit(50);
    }),

  cancel: protectedProcedure.input(ById).handler(async ({ context, input }) => {
    const m = await ownedMigration(context, input.id);
    if (!cancelMigration(m.id)) {
      throw new ORPCError("CONFLICT", { message: "migration is not in flight" });
    }
    return { ok: true as const };
  }),

  watch: protectedProcedure
    .input(ById)
    .output(eventIterator(z.custom<Migration>()))
    .handler(async function* ({ context, input, signal }) {
      let m = await ownedMigration(context, input.id);
      let last = "";
      while (!signal?.aborted) {
        const key = `${m.phase}:${m.bytesTransferred}`;
        if (key !== last) {
          last = key;
          yield m;
        }
        if (isTerminal(m)) return;
        await Bun.sleep(250);
        [m] = (await context.db.select().from(migration).where(eq(migration.id, m.id))) as [
          Migration,
        ];
      }
    }),
};
