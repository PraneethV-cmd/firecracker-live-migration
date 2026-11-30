import type { AppRouterOutputs } from "@ferry/api/routers/index";
import type { GuestEvent } from "@ferry/api/routers/sandboxes";

export type { GuestEvent };

export type Sandbox = AppRouterOutputs["sandboxes"]["get"];
export type Migration = AppRouterOutputs["migrations"]["get"];
export type Region = AppRouterOutputs["regions"][number];

export type LogItem =
  | { kind: "event"; event: GuestEvent; region: string }
  | { kind: "mark"; text: string; ok: boolean };

export const TERMINAL = new Set(["done", "failed", "rolled-back", "cancelled"]);

export const mb = (bytes: number) => `${(bytes / 1e6).toFixed(0)} MB`;
export const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
