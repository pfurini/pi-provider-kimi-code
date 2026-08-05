/**
 * Characterization of CURRENT state-isolation behavior (plan PR 1, review I10):
 * the runtime config override is module-global, so every KimiCode() factory in a
 * process shares it. This is the known limitation WS-F removes (factory-owned
 * state, PR 4) — when that lands, these assertions are expected to break loudly
 * and be replaced by per-factory isolation tests.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearRuntimeKimiCodeConfigOverride,
  getRuntimeKimiCodeConfigOverride,
  setRuntimeKimiCodeConfigOverride,
} from "../src/config.ts";

describe("runtime config override is process-global (current behavior)", () => {
  after(() => clearRuntimeKimiCodeConfigOverride());

  it("set merges onto the existing override instead of replacing it", () => {
    clearRuntimeKimiCodeConfigOverride();
    setRuntimeKimiCodeConfigOverride({ uploads: { thresholdBytes: 1024 } } as never);
    setRuntimeKimiCodeConfigOverride({ protocol: "openai" } as never);
    const override = getRuntimeKimiCodeConfigOverride() as Record<string, unknown>;
    assert.deepEqual(override.uploads, { thresholdBytes: 1024 });
    assert.equal(override.protocol, "openai");
  });

  it("the override is shared module state, visible through an independent import", async () => {
    clearRuntimeKimiCodeConfigOverride();
    setRuntimeKimiCodeConfigOverride({ protocol: "openai" } as never);
    // A second import of the module observes the same override: there is exactly
    // one override per process today, not one per factory (WS-F changes this).
    const again = await import("../src/config.ts");
    const override = again.getRuntimeKimiCodeConfigOverride() as Record<string, unknown>;
    assert.equal(override.protocol, "openai");
  });

  it("clear drops the whole override for every consumer at once", () => {
    setRuntimeKimiCodeConfigOverride({ protocol: "openai" } as never);
    clearRuntimeKimiCodeConfigOverride();
    assert.deepEqual(getRuntimeKimiCodeConfigOverride(), {});
  });
});
