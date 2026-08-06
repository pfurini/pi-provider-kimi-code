/**
 * Pins WS-F isolation (plan PR 4): the runtime config override is a pure
 * parameter of loadKimiCodeConfig, not a module-global. There is no
 * process-wide override channel any more — the `overrides` argument (threaded
 * from KimiCode() via state.overrides) is the sole one, and it is applied per
 * call with no retained state. This replaces the former characterization of the
 * process-global override that WS-F removed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../src/config.ts";
import { loadKimiCodeConfig } from "../src/config.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

describe("runtime config override is a pure parameter (WS-F)", () => {
  it("exports no process-global override setter/getter/clearer", () => {
    const mod = config as unknown as Record<string, unknown>;
    assert.equal(mod.setRuntimeKimiCodeConfigOverride, undefined);
    assert.equal(mod.replaceRuntimeKimiCodeConfigOverride, undefined);
    assert.equal(mod.clearRuntimeKimiCodeConfigOverride, undefined);
    assert.equal(mod.getRuntimeKimiCodeConfigOverride, undefined);
  });

  it("two loads with different overrides do not leak into one another", () => {
    const cwd = tempDir("kimi-iso-cwd");
    const home = tempDir("kimi-iso-home");
    const opts = { cwd, home, env: {} };

    const first = loadKimiCodeConfig(opts, { uploads: { thresholdBytes: 1024 } });
    const second = loadKimiCodeConfig(opts, { uploads: { thresholdBytes: 9999 } });
    const third = loadKimiCodeConfig(opts);

    assert.equal(first.uploads.thresholdBytes, 1024);
    // The second call is unaffected by the first: overrides are not retained.
    assert.equal(second.uploads.thresholdBytes, 9999);
    // A call with no override sees the default, proving nothing was remembered.
    assert.equal(
      third.uploads.thresholdBytes,
      config.DEFAULT_KIMI_CODE_CONFIG.uploads.thresholdBytes,
    );
  });

  it("a second independent import shares no override state (there is none)", async () => {
    const tag = "iso-reimport";
    const again = (await import(`../src/config.ts?${tag}`)) as unknown as Record<string, unknown>;
    assert.equal(again.setRuntimeKimiCodeConfigOverride, undefined);
    assert.equal(again.getRuntimeKimiCodeConfigOverride, undefined);
  });
});
