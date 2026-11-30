import { expect, test } from "bun:test";

import { hostIpFor, inNetns, nsName } from "./net";

test("each VM slot gets a distinct host address and netns", () => {
  expect(hostIpFor(0)).toBe("172.17.0.2");
  expect(hostIpFor(1)).toBe("172.17.1.2");
  expect(nsName(3)).toBe("fcns0s3");
});

test("firecracker argv is wrapped in the VM's netns", () => {
  expect(inNetns(2, ["fc", "--id", "x"])).toEqual([
    "ip",
    "netns",
    "exec",
    "fcns0s2",
    "fc",
    "--id",
    "x",
  ]);
});
