import net from "node:net";
import readline from "node:readline";

import { migration, sandbox, TERMINAL_PHASES, type Sandbox } from "@ferry/db/schema/ferry";
import { eventIterator, ORPCError } from "@orpc/server";
import { and, desc, eq, max, notInArray } from "drizzle-orm";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure } from "../index";
import { Proxy } from "../proxy";

export const GuestEvent = z.object({
  boot_id: z.string(),
  pid: z.number().int(),
  counter: z.number().int(),
  time: z.string(),
});
export type GuestEvent = z.infer<typeof GuestEvent>;

const ById = z.object({ id: z.string().min(1) });

export const view = ({ userId: _u, hostIp: _h, pubHost: _ph, pubPort: _pp, ...rest }: Sandbox) =>
  rest;

export async function ownedSandbox(
  ctx: Context & { session: { user: { id: string } } },
  id: string,
) {
  const [row] = await ctx.db
    .select()
    .from(sandbox)
    .where(and(eq(sandbox.id, id), eq(sandbox.userId, ctx.session.user.id)));
  if (!row) throw new ORPCError("NOT_FOUND", { message: `no such sandbox ${id}` });
  return row;
}

export function workerFor(ctx: Context, region: string) {
  const worker = ctx.workers.get(region);
  if (!worker) throw new ORPCError("BAD_REQUEST", { message: `unknown region ${region}` });
  return worker;
}

async function publishAndRoute(ctx: Context, sbx: Sandbox, guestPort: number) {
  const pub = await workerFor(ctx, sbx.region).client.vms.publish({ sandboxId: sbx.id, guestPort });
  ctx.proxies.get(sbx.id)?.setTarget(pub.host, pub.port);
  await ctx.db
    .update(sandbox)
    .set({ pubHost: pub.host, pubPort: pub.port })
    .where(eq(sandbox.id, sbx.id));
  return pub;
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

async function assertNotMigrating(ctx: Context, id: string) {
  const [active] = await ctx.db
    .select({ id: migration.id })
    .from(migration)
    .where(and(eq(migration.sandboxId, id), notInArray(migration.phase, [...TERMINAL_PHASES])));
  if (active) throw new ORPCError("CONFLICT", { message: "sandbox is migrating" });
}

async function* tailGuest(ctx: Context, id: string, signal?: AbortSignal) {
  while (!signal?.aborted) {
    const [row] = await ctx.db.select().from(sandbox).where(eq(sandbox.id, id));
    if (!row?.pubHost || !row.pubPort) {
      await Bun.sleep(500);
      continue;
    }
    const { pubHost, pubPort } = row;
    const sock = net.connect(pubPort, pubHost);
    sock.on("error", () => {});
    const onAbort = () => sock.destroy();
    signal?.addEventListener("abort", onAbort);
    const watch = setInterval(async () => {
      const [cur] = await ctx.db.select().from(sandbox).where(eq(sandbox.id, id));
      if (cur?.pubHost !== pubHost || cur?.pubPort !== pubPort) sock.destroy();
    }, 500);
    try {
      for await (const line of readline.createInterface({ input: sock })) {
        const parsed = GuestEvent.safeParse(parseJson(line));
        if (parsed.success) yield parsed.data;
      }
    } finally {
      clearInterval(watch);
      signal?.removeEventListener("abort", onAbort);
    }
    await Bun.sleep(300);
  }
}

export const sandboxesRouter = {
  list: protectedProcedure.handler(async ({ context }) => {
    const rows = await context.db
      .select()
      .from(sandbox)
      .where(eq(sandbox.userId, context.session.user.id))
      .orderBy(desc(sandbox.createdAt));
    return rows.map(view);
  }),

  get: protectedProcedure
    .input(ById)
    .handler(async ({ context, input }) => view(await ownedSandbox(context, input.id))),

  create: protectedProcedure
    .input(
      z.object({
        region: z.string().min(1),
        cpu: z.number().int().min(1).max(32),
        memoryMb: z.number().int().min(128).max(65536),
      }),
    )
    .handler(async ({ context, input }) => {
      const worker = workerFor(context, input.region);
      const id = `sbx-${crypto.randomUUID().slice(0, 8)}`;
      const { hostIp } = await worker.client.vms.create({ sandboxId: id, ...input });
      const [row] = await context.db
        .insert(sandbox)
        .values({ id, userId: context.session.user.id, hostIp, ...input })
        .returning();
      if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");
      return view(row);
    }),

  writeFile: protectedProcedure
    .input(ById.extend({ path: z.string().startsWith("/"), content: z.string() }))
    .handler(async ({ context, input }) => {
      const sbx = await ownedSandbox(context, input.id);
      const contentB64 = Buffer.from(input.content).toString("base64");
      return workerFor(context, sbx.region).client.vms.writeFile({
        sandboxId: sbx.id,
        path: input.path,
        contentB64,
      });
    }),

  exec: protectedProcedure
    .input(ById.extend({ command: z.string().min(1), background: z.boolean().default(false) }))
    .handler(async ({ context, input }) => {
      const sbx = await ownedSandbox(context, input.id);
      return workerFor(context, sbx.region).client.vms.exec({
        sandboxId: sbx.id,
        command: input.command,
        background: input.background,
      });
    }),

  expose: protectedProcedure
    .input(ById.extend({ guestPort: z.number().int().min(1).max(65535) }))
    .handler(async ({ context, input }) => {
      const sbx = await ownedSandbox(context, input.id);
      if (sbx.proxyPort) throw new ORPCError("CONFLICT", { message: "a port is already exposed" });
      const [{ top } = { top: null }] = await context.db
        .select({ top: max(sandbox.proxyPort) })
        .from(sandbox);
      const proxyPort = (top ?? context.proxyPortBase - 1) + 1;
      await context.db
        .update(sandbox)
        .set({ guestPort: input.guestPort, proxyPort })
        .where(eq(sandbox.id, sbx.id));
      const proxy = new Proxy(proxyPort);
      context.proxies.set(sbx.id, proxy);
      await proxy.listen();
      await publishAndRoute(context, sbx, input.guestPort);
      return { guestPort: input.guestPort, proxyPort };
    }),

  pause: protectedProcedure.input(ById).handler(async ({ context, input }) => {
    const sbx = await ownedSandbox(context, input.id);
    await assertNotMigrating(context, sbx.id);
    await workerFor(context, sbx.region).client.vms.pause({ sandboxId: sbx.id });
    await context.db.update(sandbox).set({ state: "paused" }).where(eq(sandbox.id, sbx.id));
    return { ...view(sbx), state: "paused" as const };
  }),

  resume: protectedProcedure.input(ById).handler(async ({ context, input }) => {
    const sbx = await ownedSandbox(context, input.id);
    await assertNotMigrating(context, sbx.id);
    await workerFor(context, sbx.region).client.vms.resume({ sandboxId: sbx.id });
    await context.db.update(sandbox).set({ state: "running" }).where(eq(sandbox.id, sbx.id));
    return { ...view(sbx), state: "running" as const };
  }),

  reset: protectedProcedure.input(ById).handler(async ({ context, input }) => {
    const sbx = await ownedSandbox(context, input.id);
    await assertNotMigrating(context, sbx.id);
    const { client } = workerFor(context, sbx.region);
    await client.vms.fence({ sandboxId: sbx.id });
    const { hostIp } = await client.vms.create({
      sandboxId: sbx.id,
      cpu: sbx.cpu,
      memoryMb: sbx.memoryMb,
    });
    await context.db
      .update(sandbox)
      .set({ hostIp, state: "running" })
      .where(eq(sandbox.id, sbx.id));
    if (sbx.guestPort) await publishAndRoute(context, sbx, sbx.guestPort);
    return { ...view(sbx), state: "running" as const };
  }),

  events: protectedProcedure
    .input(ById)
    .output(eventIterator(GuestEvent))
    .handler(async function* ({ context, input, signal }) {
      await ownedSandbox(context, input.id);
      yield* tailGuest(context, input.id, signal);
    }),
};
