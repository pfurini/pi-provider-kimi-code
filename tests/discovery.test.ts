import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { DEFAULT_KIMI_MODEL_INPUT, getBaseUrl } from "../src/constants.ts";
import {
  applyKimiOAuthExtrasToModel,
  buildKimiModelFromConfig,
  buildKimiThinkingLevelMap,
  resolveKimiModelConfig,
} from "../src/models.ts";
import {
  catalogHasAnyModelMetadata,
  isOfficialKimiModelsUrl,
  notifyCatalogMetadataMissing,
  resetCatalogMetadataWarning,
} from "../src/catalog.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";
import { isKimiAuthErrorMessage } from "../src/auth.ts";
import type { Api, Model } from "@earendil-works/pi-ai";

beforeEach(() => {
  delete process.env.KIMI_CODE_BASE_URL;
  delete process.env.KIMI_BASE_URL;
  delete process.env.KIMI_MODEL_NAME;
  delete process.env.KIMI_MODEL_MAX_CONTEXT_SIZE;
  delete process.env.KIMI_MODEL_CAPABILITIES;
  delete process.env.KIMI_CODE_OAUTH_HOST;
  delete process.env.KIMI_OAUTH_HOST;
  delete process.env.PI_CODING_AGENT_DIR;
});

// The ad-hoc discovery flow (discoverKimiModelMetadata, refreshModelExtras,
// startModelDiscovery) is retired (plan PR 8, WS-C): the catalog is now
// driven through Pi's models.refresh()/refreshModels contract via
// createKimiRefreshModels (src/catalog.ts), which reuses the same
// parseKimiModelMetadata/parseCatalogResponse parse logic exercised here —
// see tests/catalog-refresh.test.ts for the fresh/stale/offline/force/
// abort/timeout/malformed matrix and the field-parsing coverage that used to
// live in this describe block. Only the URL-gate helpers survive here.
describe("isOfficialKimiModelsUrl", () => {
  it("accepts the canonical Kimi Code catalog URL", () => {
    assert.equal(isOfficialKimiModelsUrl("https://api.kimi.com/coding/v1/models"), true);
  });

  it("rejects a path that is missing the /v1 segment", () => {
    assert.equal(isOfficialKimiModelsUrl("https://api.kimi.com/coding/models"), false);
  });

  it("rejects a custom base URL, even at the same path shape (no entitlement trust for proxies)", () => {
    assert.equal(isOfficialKimiModelsUrl("https://proxy.example.com/coding/v1/models"), false);
  });

  it("rejects an unparsable URL", () => {
    assert.equal(isOfficialKimiModelsUrl("not a url"), false);
  });
});

describe("getBaseUrl (plan PR 7, protocol removal)", () => {
  it("returns the coding base URL with no protocol argument", () => {
    assert.equal(getBaseUrl(), "https://api.kimi.com/coding/v1");
  });

  it("still honors KIMI_CODE_BASE_URL / KIMI_BASE_URL overrides", () => {
    const originalCode = process.env.KIMI_CODE_BASE_URL;
    const originalPlain = process.env.KIMI_BASE_URL;
    try {
      delete process.env.KIMI_BASE_URL;
      process.env.KIMI_CODE_BASE_URL = "https://proxy.example.com/kimi";
      assert.equal(getBaseUrl(), "https://proxy.example.com/kimi");

      delete process.env.KIMI_CODE_BASE_URL;
      process.env.KIMI_BASE_URL = "https://official.example.com/kimi";
      assert.equal(getBaseUrl(), "https://official.example.com/kimi");
    } finally {
      if (originalCode === undefined) delete process.env.KIMI_CODE_BASE_URL;
      else process.env.KIMI_CODE_BASE_URL = originalCode;
      if (originalPlain === undefined) delete process.env.KIMI_BASE_URL;
      else process.env.KIMI_BASE_URL = originalPlain;
    }
  });
});

describe("Kimi model pricing", () => {
  const baseline = { contextWindow: 262144 };

  it("uses the official international USD prices for the current catalog", () => {
    const standard = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, undefined, baseline);
    const highSpeed = buildKimiModelFromConfig(
      DEFAULT_KIMI_CODE_CONFIG.model,
      "kimi-for-coding-highspeed",
      baseline,
    );
    const k3 = buildKimiModelFromConfig(DEFAULT_KIMI_CODE_CONFIG.model, "k3", baseline);

    assert.deepEqual(standard.cost, { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95 });
    assert.deepEqual(highSpeed.cost, { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 1.9 });
    assert.deepEqual(k3.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 });
  });
});

describe("buildKimiThinkingLevelMap", () => {
  it("exposes only Pi levels backed by server-advertised efforts", () => {
    assert.deepEqual(
      buildKimiThinkingLevelMap(DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap, {
        supportsThinkingType: "only",
        supportEfforts: ["low", "high", "max"],
      }),
      {
        off: null,
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
    );
  });
});

describe("applyKimiOAuthExtrasToModel", () => {
  it("applies server capabilities to the registered Kimi model", () => {
    const model: Model<Api> = {
      id: "kimi-for-coding",
      name: "Kimi for Coding",
      provider: "kimi-coding",
      api: "anthropic-messages" as Api,
      baseUrl: "https://api.kimi.com/coding",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32000,
    };

    const result = applyKimiOAuthExtrasToModel(model, {
      wireModelId: "kimi-k2-next",
      modelDisplay: "Kimi K2 Next",
      contextLength: 1048576,
      supportsReasoning: true,
      supportsImageIn: true,
      protocol: "anthropic",
    }) as Model<Api> & { wireModelId?: string; wireProtocol?: string; input: string[] };

    assert.equal(result.name, "Kimi K2 Next");
    assert.equal(result.contextWindow, 1048576);
    assert.equal(result.wireModelId, "kimi-k2-next");
    assert.equal(result.wireProtocol, "anthropic");
    assert.equal(result.reasoning, true);
    assert.deepEqual(result.input, ["text", "image"]);
  });

  it("sets supportsThinkingType on the model when present in extras", () => {
    const model: Model<Api> = {
      id: "kimi-for-coding",
      name: "Kimi for Coding",
      provider: "kimi-coding",
      api: "openai-completions" as Api,
      baseUrl: "https://api.kimi.com/coding/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32000,
    };

    const onlyResult = applyKimiOAuthExtrasToModel(model, {
      supportsThinkingType: "only",
    }) as Model<Api> & { supportsThinkingType?: "only" | "no" | "both" };
    assert.equal(onlyResult.reasoning, true);
    assert.equal(onlyResult.supportsThinkingType, "only");

    const noResult = applyKimiOAuthExtrasToModel(model, {
      supportsThinkingType: "no",
    }) as Model<Api> & { supportsThinkingType?: "only" | "no" | "both" };
    assert.equal(noResult.reasoning, false);
    assert.equal(noResult.supportsThinkingType, "no");

    const bothResult = applyKimiOAuthExtrasToModel(model, {
      supportsThinkingType: "both",
    }) as Model<Api> & { supportsThinkingType?: "only" | "no" | "both" };
    assert.equal(bothResult.reasoning, true);
    assert.equal(bothResult.supportsThinkingType, "both");
  });

  it("preserves image input when only video support is reported false", () => {
    const model: Model<Api> = {
      id: "kimi-for-coding",
      name: "Kimi for Coding",
      provider: "kimi-coding",
      api: "openai-completions" as Api,
      baseUrl: "https://api.kimi.com/coding/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32000,
    };

    const result = applyKimiOAuthExtrasToModel(model, {
      supportsVideoIn: false,
    }) as Model<Api> & { input: string[] };

    assert.deepEqual(result.input, ["text", "image"]);
  });

  it("does not set supportsThinkingType when not in extras", () => {
    const model: Model<Api> = {
      id: "kimi-for-coding",
      name: "Kimi for Coding",
      provider: "kimi-coding",
      api: "openai-completions" as Api,
      baseUrl: "https://api.kimi.com/coding/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32000,
    };

    const result = applyKimiOAuthExtrasToModel(model, {
      supportsReasoning: true,
    }) as Model<Api> & { supportsThinkingType?: "only" | "no" | "both" };
    assert.equal(result.reasoning, true);
    assert.equal(result.supportsThinkingType, undefined);
  });

  it("clears supportsThinkingType when extras has supportsReasoning but not supportsThinkingType", () => {
    const model: Model<Api> & { supportsThinkingType?: "only" | "no" | "both" } = {
      id: "kimi-for-coding",
      name: "Kimi for Coding",
      provider: "kimi-coding",
      api: "openai-completions" as Api,
      baseUrl: "https://api.kimi.com/coding/v1",
      reasoning: true,
      supportsThinkingType: "only",
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32000,
    };

    const result = applyKimiOAuthExtrasToModel(model, {
      supportsReasoning: false,
    }) as Model<Api> & { supportsThinkingType?: "only" | "no" | "both" };
    assert.equal(result.reasoning, false);
    assert.equal(result.supportsThinkingType, undefined);
  });
});

describe("resolveKimiModelConfig", () => {
  it("preserves configured image input when only video support is reported false", () => {
    const result = resolveKimiModelConfig(DEFAULT_KIMI_CODE_CONFIG.model, {
      supportsVideoIn: false,
    });

    assert.deepEqual(result.input, ["text", "image"]);
  });
});

describe("DEFAULT_KIMI_MODEL_INPUT", () => {
  it("advertises text and image input by default", () => {
    assert.deepEqual([...DEFAULT_KIMI_MODEL_INPUT], ["text", "image"]);
  });
});

describe("isKimiAuthErrorMessage", () => {
  it("recognizes auth failures that should trigger token refresh", () => {
    assert.equal(isKimiAuthErrorMessage("401 Unauthorized"), true);
    assert.equal(isKimiAuthErrorMessage("incorrect API KEY"), true);
    assert.equal(isKimiAuthErrorMessage("invalid api key"), true);
  });

  it("recognizes Kimi's production 401 text even without a status-code prefix", () => {
    assert.equal(
      isKimiAuthErrorMessage(
        "The API Key appears to be invalid or may have expired. Please verify your credentials and try again.",
      ),
      true,
    );
    assert.equal(
      isKimiAuthErrorMessage(
        '{"error":{"message":"bad credentials","type":"invalid_authentication_error"}}',
      ),
      true,
    );
  });

  it("does not classify membership permission failures as auth failures", () => {
    assert.equal(
      isKimiAuthErrorMessage(
        "401 Your current subscription does not have access to k3. Upgrade to a Moderato plan or above.",
      ),
      false,
    );
    assert.equal(
      isKimiAuthErrorMessage(
        "401 Your current plan supports only kimi-k3 up to 256K context. 1M context is available on higher-tier plans.",
      ),
      false,
    );
    assert.equal(
      isKimiAuthErrorMessage(
        "401 Your current subscription does not have access to kimi-for-coding-highspeed.",
      ),
      false,
    );
  });

  it("does not classify transient or generic errors as auth failures", () => {
    assert.equal(isKimiAuthErrorMessage("500 internal server error"), false);
    assert.equal(isKimiAuthErrorMessage("429 rate limited"), false);
    assert.equal(isKimiAuthErrorMessage("network socket closed"), false);
  });
});

describe("degraded catalog is announced at the response level, not per model", () => {
  // Grounded in the real catalog (tests/fixtures/kimi-coding-v1-models.2026-07-29.json):
  //   - k3 / k3-256k          : supports_thinking_type "only" + think_efforts -> effort dial
  //   - kimi-for-coding[-hs]  : supports_thinking_type "only", NO think_efforts. They think,
  //                             expose no low/high/max dial. Authoritative, NOT a failure.
  // This branch is only reached on a successful fetch (200 + parseable JSON);
  // every auth/network failure returns the cached snapshot earlier. So an empty
  // catalog here is NOT an auth failure and does NOT widen the effort menu (the
  // override list rebuilds from the native snapshot and keeps each model's
  // native thinking map). The real, response-wide consequence is stale model
  // names, context windows, and available-model list. The contract: announce
  // ONLY when the response carried no recognizable models, stay silent for a
  // healthy catalog AND for a populated one that merely omits un-entitled
  // models, and surface it through pi's UI (stderr when headless).
  const map = DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap;

  // --- buildKimiThinkingLevelMap: unchanged behavior (no fix here) ----------

  it("returns undefined when the catalog advertised no efforts for the model", () => {
    assert.equal(buildKimiThinkingLevelMap(map, { supportsThinkingType: "only" }), undefined);
    assert.equal(buildKimiThinkingLevelMap(map, {}), undefined);
  });

  it("with efforts, exposes only pi levels backed by a server-advertised effort", () => {
    assert.deepEqual(
      buildKimiThinkingLevelMap(map, {
        supportsThinkingType: "only",
        supportEfforts: ["low", "high", "max"],
      }),
      {
        off: null,
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
    );
  });

  // --- catalogHasAnyModelMetadata: healthy vs degraded vs entitlement -------

  it("healthy catalog (any model carries metadata) is NOT degraded", () => {
    const extras = {
      modelCatalog: { "kimi-for-coding": { supportsThinkingType: "only" as const } },
      modelCatalogVersion: 1,
    };
    assert.equal(catalogHasAnyModelMetadata(extras), true);
  });

  it("entitlement partial catalog (only some models present) is NOT degraded", () => {
    // Base-tier account: catalog carries kimi-for-coding but omits highspeed/k3.
    const extras = {
      modelCatalog: { "kimi-for-coding": { contextLength: 262144 } },
      modelCatalogVersion: 1,
    };
    assert.equal(catalogHasAnyModelMetadata(extras), true);
  });

  it("populated catalog WITHOUT kimi-for-coding is still NOT degraded", () => {
    // Regression: the old per-snapshot probe leaned on getKimiModelMetadata's
    // kimi-for-coding fallback, so a healthy catalog that omits that id would
    // false-alarm. Reading modelCatalog directly must stay silent here.
    const extras = { modelCatalog: { k3: { contextLength: 262144 } }, modelCatalogVersion: 1 };
    assert.equal(catalogHasAnyModelMetadata(extras), true);
  });

  it("empty response (metadata for no one) IS degraded", () => {
    assert.equal(catalogHasAnyModelMetadata({}), false);
  });

  // --- notifyCatalogMetadataMissing: the user-facing announcement -----------

  function stateWithCapturedNotify(): {
    state: KimiRuntimeState;
    calls: Array<{ message: string; type?: string }>;
  } {
    const calls: Array<{ message: string; type?: string }> = [];
    const state = {
      notify: (message: string, type?: "info" | "warning" | "error") => {
        calls.push({ message, type });
      },
    } as unknown as KimiRuntimeState;
    return { state, calls };
  }

  it("announces once as a warning describing stale metadata, not an auth failure", () => {
    const { state, calls } = stateWithCapturedNotify();
    notifyCatalogMetadataMissing(state);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.type, "warning");
    assert.match(calls[0]!.message, /\/models/);
    // The branch fires on a successful 200, so it must NOT blame auth, and it
    // must NOT claim the thinking/effort menu is affected.
    assert.doesNotMatch(calls[0]!.message, /authenticate|credential|token/i);
    assert.doesNotMatch(calls[0]!.message, /reject|thinking level/i);
  });

  it("dedupes within an episode, then re-announces after a healthy refresh resets it", () => {
    const { state, calls } = stateWithCapturedNotify();
    notifyCatalogMetadataMissing(state);
    notifyCatalogMetadataMissing(state); // same episode -> silent
    assert.equal(calls.length, 1);
    resetCatalogMetadataWarning(state); // a later healthy refresh clears the flag
    notifyCatalogMetadataMissing(state); // fresh degradation -> announces again
    assert.equal(calls.length, 2);
  });

  // Delivery must never be lost: the dedup flag is burned only after the
  // message actually reaches a channel. When no UI notifier is bound (or it
  // throws) the message falls back to console.warn (stderr) instead of
  // vanishing, and only THEN is the one-shot consumed.
  function captureConsoleWarn(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    return {
      lines,
      restore: () => {
        console.warn = original;
      },
    };
  }

  it("falls back to stderr (not silence) when no notifier is bound, then dedupes", () => {
    const { lines, restore } = captureConsoleWarn();
    try {
      const state = {} as KimiRuntimeState;
      notifyCatalogMetadataMissing(state);
      // Delivered on the fallback channel, and the flag was burned only after.
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /\/models/);
      assert.equal(state.warnedCatalogMetadataMissing, true);
      // Same episode stays silent on every channel.
      notifyCatalogMetadataMissing(state);
      assert.equal(lines.length, 1);
    } finally {
      restore();
    }
  });

  it("routes a throwing UI notifier to stderr rather than losing the message", () => {
    const { lines, restore } = captureConsoleWarn();
    try {
      const throwing = {
        notify: () => {
          throw new Error("UI layer exploded");
        },
      } as unknown as KimiRuntimeState;
      assert.doesNotThrow(() => notifyCatalogMetadataMissing(throwing));
      assert.equal(lines.length, 1);
      assert.equal(throwing.warnedCatalogMetadataMissing, true);
    } finally {
      restore();
    }
  });
});
