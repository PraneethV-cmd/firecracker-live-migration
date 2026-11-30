import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { oc, type ContractRouterClient } from "@orpc/contract";
import { z } from "zod";

export const SandboxId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "invalid sandbox id");

export const SNAPSHOT_FILES = ["vmstate", "memfile", "rootfs.ext4"] as const;
export const SnapshotFile = z.enum(SNAPSHOT_FILES);

const ById = z.object({ sandboxId: SandboxId });
const Ok = z.object({ ok: z.literal(true) });
const Size = z.object({
  cpu: z.number().int().min(1).max(32),
  memoryMb: z.number().int().min(128),
});

export const ExecResult = z.object({
  ok: z.boolean(),
  pid: z.number().int().optional(),
  code: z.number().int().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  error: z.string().optional(),
});
export type ExecResult = z.infer<typeof ExecResult>;

export const agentContract = {
  ping: oc.output(z.object({ name: z.string() })),
  vms: {
    create: oc.input(ById.extend(Size.shape)).output(z.object({ hostIp: z.string() })),
    restore: oc
      .input(ById.extend(Size.shape).extend({ sourceUrl: z.url() }))
      .output(z.object({ hostIp: z.string(), bytes: z.number().int() })),
    writeFile: oc
      .input(ById.extend({ path: z.string().startsWith("/"), contentB64: z.base64() }))
      .output(Ok),
    exec: oc
      .input(ById.extend({ command: z.string().min(1), background: z.boolean() }))
      .output(ExecResult),
    pause: oc.input(ById).output(Ok),
    resume: oc.input(ById).output(Ok),
    snapshot: oc.input(ById).output(z.object({ bytes: z.number().int() })),
    publish: oc
      .input(ById.extend({ guestPort: z.number().int().min(1).max(65535) }))
      .output(z.object({ host: z.string(), port: z.number().int() })),
    health: oc.input(ById).output(z.object({ healthy: z.boolean() })),
    fence: oc.input(ById).output(Ok),
  },
};

export type AgentClient = ContractRouterClient<typeof agentContract>;

export const snapshotFilePath = (sandboxId: string, file: (typeof SNAPSHOT_FILES)[number]) =>
  `/snapshots/${sandboxId}/${file}`;

export function createAgentClient(baseUrl: string, token: string): AgentClient {
  const link = new RPCLink({
    url: `${baseUrl}/rpc`,
    headers: { authorization: `Bearer ${token}` },
  });
  return createORPCClient(link);
}
