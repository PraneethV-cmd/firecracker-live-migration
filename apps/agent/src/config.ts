import "varlock/auto-load";
import path from "node:path";

import { ENV } from "./env.generated";

export { ENV };

const repoRoot = path.resolve(import.meta.dir, "../../..");
const assets = ENV.FERRY_ASSETS_DIR || path.join(repoRoot, "assets");
const run = ENV.FERRY_RUN_DIR || path.join(repoRoot, "run");

export const paths = {
  firecracker: path.join(assets, "firecracker"),
  kernel: path.join(assets, "vmlinux"),
  rootfsTemplate: path.join(assets, "rootfs.ext4"),
  disks: path.join(run, "disks"),
  vms: path.join(run, ENV.AGENT_NAME, "vms"),
};
