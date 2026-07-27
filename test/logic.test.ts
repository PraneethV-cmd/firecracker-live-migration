// Pure-logic tests that run anywhere (no KVM needed). They cover the two pieces
// most likely to break silently: migration idempotency bookkeeping and the
// per-VM host address math. Full-stack failure tests (dest-down, interrupted
// transfer, A->B->A) run against a live `make local-up` — see README.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claimMigration, existingMigration, putMigration } from "../src/control-plane/state.ts";
import { hostIpFor, nsName } from "../src/worker-agent/net.ts";
import type { Migration } from "../src/shared/types.ts";

const mk = (id: string, phase: Migration["phase"]): Migration => ({
  id, sandboxId: "sbx1", from: "worker-a", to: "worker-b",
  phase, bytesTransferred: 0, bytesTotal: 0, startedAt: 0, timings: [],
});

test("in-flight migration is reused (idempotency)", () => {
  const m = putMigration(mk("mig1", "transferring"));
  claimMigration("sbx1", "worker-b", m.id);
  assert.equal(existingMigration("sbx1", "worker-b")?.id, "mig1");
});

test("terminal migration is NOT reused (a new move can start)", () => {
  const m = putMigration(mk("mig2", "done"));
  claimMigration("sbx1", "worker-b", m.id);
  // last claim wins; mig2 is done -> not reusable
  assert.equal(existingMigration("sbx1", "worker-b"), undefined);
});

test("each VM slot gets a distinct host-side address + netns", () => {
  assert.equal(hostIpFor(0), "172.17.0.2");
  assert.equal(hostIpFor(1), "172.17.1.2");
  assert.notEqual(hostIpFor(0), hostIpFor(1));
  assert.equal(nsName(3), "fcns0s3"); // worker index 0 (AGENT_INDEX unset in test)
});
