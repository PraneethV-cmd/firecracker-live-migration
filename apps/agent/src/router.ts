import { agentContract } from "@ferry/agent-contract";
import { implement } from "@orpc/server";

import { ENV } from "./config";
import * as vm from "./vm/manager";

const os = implement(agentContract);
const ok = { ok: true } as const;

export const router = os.router({
  ping: os.ping.handler(() => ({ name: ENV.AGENT_NAME })),
  vms: {
    create: os.vms.create.handler(({ input }) =>
      vm.createVm(input.sandboxId, input.cpu, input.memoryMb),
    ),
    restore: os.vms.restore.handler(({ input }) =>
      vm.restore(input.sandboxId, input.sourceUrl, input.cpu, input.memoryMb),
    ),
    writeFile: os.vms.writeFile.handler(async ({ input }) => {
      await vm.writeFile(input.sandboxId, input.path, input.contentB64);
      return ok;
    }),
    exec: os.vms.exec.handler(({ input }) =>
      vm.exec(input.sandboxId, input.command, input.background),
    ),
    pause: os.vms.pause.handler(async ({ input }) => {
      await vm.pause(input.sandboxId);
      return ok;
    }),
    resume: os.vms.resume.handler(async ({ input }) => {
      await vm.resume(input.sandboxId);
      return ok;
    }),
    snapshot: os.vms.snapshot.handler(({ input }) => vm.snapshot(input.sandboxId)),
    publish: os.vms.publish.handler(({ input }) => vm.publish(input.sandboxId, input.guestPort)),
    health: os.vms.health.handler(({ input }) => vm.health(input.sandboxId)),
    fence: os.vms.fence.handler(async ({ input }) => {
      await vm.fence(input.sandboxId);
      return ok;
    }),
  },
});
