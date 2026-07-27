// Request-body schemas. One declarative source of truth for the /v1 API,
// enforced at the edge by @hono/zod-validator (invalid input -> 400 automatically).
import { z } from "zod";

export const CreateSandbox = z.object({
  region: z.string().min(1),
  cpu: z.number().int().positive(),
  memoryMb: z.number().int().positive(),
});

export const WriteFile = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const RunCommand = z.object({
  command: z.string().min(1),
  background: z.boolean().optional().default(false),
});

export const ExposePort = z.object({
  guestPort: z.number().int().positive(),
});

export const StartMigration = z.object({
  destination: z.string().min(1),
  fault: z.string().optional(), // demo fault injection (e.g. "restore")
});

export type CreateSandbox = z.infer<typeof CreateSandbox>;
export type WriteFile = z.infer<typeof WriteFile>;
export type RunCommand = z.infer<typeof RunCommand>;
export type ExposePort = z.infer<typeof ExposePort>;
export type StartMigration = z.infer<typeof StartMigration>;
