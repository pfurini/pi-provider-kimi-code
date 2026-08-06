import { describe, it } from "node:test";

import assert from "node:assert/strict";

// Encodes the window-cap invariant: a model's output cap (maxTokens) tracks its
// context window. pi-ai clamps the request cap to contextWindow - used - 4096
// (clampMaxTokensToContext), so maxTokens = contextWindow yields the official
// kimi-code output budget (maxCtx clamped to maxCtx - used) instead of a fixed
// small cap that truncates long max-effort reasoning. These fail if either
// contextWindow-update site (buildKimiModelFromConfig, applyKimiOAuthExtrasToModel)
// stops reconciling maxTokens.
//
// buildKimiModelFromConfig takes the context/output baseline as an explicit
// parameter (plan PR 7, WS-H — no config/native default is hardcoded here;
// production never calls this test-only construction helper).
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { applyKimiOAuthExtrasToModel, buildKimiModelFromConfig } from "../src/models.ts";

const NATIVE_BASELINE = { contextWindow: 262144 };

describe("window-cap invariant: maxTokens tracks contextWindow", () => {
  it("buildKimiModelFromConfig caps maxTokens at the baseline context window when maxTokens is omitted", () => {
    const model = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, "k3", NATIVE_BASELINE);
    assert.equal(model.contextWindow, NATIVE_BASELINE.contextWindow);
    assert.equal(model.maxTokens, model.contextWindow);
  });

  it("applyKimiOAuthExtrasToModel re-caps maxTokens when discovery grows the window", () => {
    const base = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, "k3", NATIVE_BASELINE);
    const discovered = applyKimiOAuthExtrasToModel(base, { contextLength: 1048576 });
    assert.equal(discovered.contextWindow, 1048576);
    assert.equal(discovered.maxTokens, 1048576);
  });

  it("keeps maxTokens tracking the window when extras carry no contextLength", () => {
    const base = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, "k3", NATIVE_BASELINE);
    const unchanged = applyKimiOAuthExtrasToModel(base, {});
    assert.equal(unchanged.contextWindow, base.contextWindow);
    assert.equal(unchanged.maxTokens, unchanged.contextWindow);
  });

  it("preserves an explicitly supplied baseline maxTokens at build time", () => {
    const model = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, "k3", {
      contextWindow: 262144,
      maxTokens: 8000,
    });
    assert.equal(model.maxTokens, 8000);
  });

  it("preserves an explicitly supplied maxTokens when discovery grows the window", () => {
    const base = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, "k3", {
      contextWindow: 262144,
      maxTokens: 8000,
    });
    const discovered = applyKimiOAuthExtrasToModel(base, { contextLength: 1048576 });
    assert.equal(discovered.contextWindow, 1048576);
    assert.equal(discovered.maxTokens, 8000);
  });
});
