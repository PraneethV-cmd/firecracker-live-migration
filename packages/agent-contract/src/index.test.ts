import { describe, expect, test } from "bun:test";

import { SandboxId } from "./index";

describe("SandboxId", () => {
  test("accepts control-plane ids", () => {
    expect(SandboxId.safeParse("sbx-1a2b3c4d").success).toBe(true);
  });

  test("rejects path traversal and characters Firecracker refuses", () => {
    for (const bad of ["../etc", "a/b", "sbx_1", "", "x".repeat(65)]) {
      expect(SandboxId.safeParse(bad).success).toBe(false);
    }
  });
});
