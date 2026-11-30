import { defineRelationsPart, sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";

export const sandboxState = pgEnum("sandbox_state", ["running", "paused"]);

export const migrationPhase = pgEnum("migration_phase", [
  "precheck",
  "snapshotting",
  "transferring",
  "resuming",
  "health",
  "cutover",
  "fencing",
  "done",
  "failed",
  "rolled-back",
  "cancelled",
]);

export const TERMINAL_PHASES = ["done", "failed", "rolled-back", "cancelled"] as const;

export type MigrationPhase = (typeof migrationPhase.enumValues)[number];
export type PhaseTiming = { phase: MigrationPhase; ms: number };

export const sandbox = pgTable(
  "sandbox",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    cpu: integer("cpu").notNull(),
    memoryMb: integer("memory_mb").notNull(),
    state: sandboxState("state").notNull().default("running"),
    hostIp: text("host_ip").notNull(),
    guestPort: integer("guest_port"),
    proxyPort: integer("proxy_port").unique(),
    pubHost: text("pub_host"),
    pubPort: integer("pub_port"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("sandbox_user_idx").on(t.userId)],
);

export const migration = pgTable(
  "migration",
  {
    id: text("id").primaryKey(),
    sandboxId: text("sandbox_id")
      .notNull()
      .references(() => sandbox.id, { onDelete: "cascade" }),
    from: text("from_region").notNull(),
    to: text("to_region").notNull(),
    phase: migrationPhase("phase").notNull().default("precheck"),
    bytesTransferred: bigint("bytes_transferred", { mode: "number" }).notNull().default(0),
    bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
    pauseMs: integer("pause_ms"),
    error: text("error"),
    timings: jsonb("timings").$type<PhaseTiming[]>().notNull().default([]),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [
    index("migration_sandbox_idx").on(t.sandboxId),
    uniqueIndex("migration_one_active_idx")
      .on(t.sandboxId)
      .where(sql`${t.phase} NOT IN ('done', 'failed', 'rolled-back', 'cancelled')`),
  ],
);

export type Sandbox = typeof sandbox.$inferSelect;
export type Migration = typeof migration.$inferSelect;

export const ferryRelations = defineRelationsPart({ user, sandbox, migration }, (r) => ({
  sandbox: {
    owner: r.one.user({ from: r.sandbox.userId, to: r.user.id }),
    migrations: r.many.migration({ from: r.sandbox.id, to: r.migration.sandboxId }),
  },
  migration: {
    sandbox: r.one.sandbox({ from: r.migration.sandboxId, to: r.sandbox.id }),
  },
}));
