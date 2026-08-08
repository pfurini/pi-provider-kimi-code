import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { DEFAULT_KIMI_MODEL_INPUT, getBaseUrl } from "../src/constants.ts";
import {
  __resetMissingEffortWarnings,
  applyKimiOAuthExtrasToModel,
  buildKimiModelFromConfig,
  buildKimiThinkingLevelMap,
  resolveKimiModelConfig,
} from "../src/models.ts";
import { isOfficialKimiModelsUrl } from "../src/catalog.ts";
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

describe("missing thinking-effort metadata is announced, not silent", () => {
  // Regression guard for 2026-08-08: a rotated-away Kimi credential made the
  // catalog refresh fail, models resolved without `supportEfforts`, and pi's
  // settings menu silently grew from three thinking levels to eight. It read
  // as a provider regression; it was a login problem. The fallback itself is
  // correct - it must not error - so the contract is that it SAYS SO.
  const reasoningModel = (): Model<Api> => ({
    id: "k3",
    name: "Kimi K3",
    provider: "kimi-coding",
    api: "anthropic-messages" as Api,
    baseUrl: "https://api.kimi.com/coding",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 32000,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
  });

  function captureWarnings(fn: () => void): string[] {
    const seen: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void seen.push(args.map(String).join(" "));
    try { fn(); } finally { console.warn = original; }
    return seen;
  }

  it("warns, names the model, and points at authentication", () => {
    __resetMissingEffortWarnings();
    const warnings = captureWarnings(() => {
      applyKimiOAuthExtrasToModel(
        reasoningModel(),
        { supportsReasoning: true },            // discovery failed: no supportEfforts
        DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
      );
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /k3/);
    assert.match(warnings[0]!, /authentication/i);
  });

  it("drops the constraint rather than erroring, so the session still works", () => {
    __resetMissingEffortWarnings();
    let result!: Model<Api>;
    captureWarnings(() => {
      result = applyKimiOAuthExtrasToModel(
        reasoningModel(),
        { supportsReasoning: true },
        DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
      );
    });
    assert.equal(result.thinkingLevelMap, undefined);
  });

  it("warns once per model id, not once per resolve", () => {
    __resetMissingEffortWarnings();
    const warnings = captureWarnings(() => {
      for (let i = 0; i < 5; i++) {
        applyKimiOAuthExtrasToModel(
          reasoningModel(),
          { supportsReasoning: true },
          DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
        );
      }
    });
    assert.equal(warnings.length, 1);
  });

  it("stays silent when discovery SUCCEEDED", () => {
    __resetMissingEffortWarnings();
    const warnings = captureWarnings(() => {
      const result = applyKimiOAuthExtrasToModel(
        reasoningModel(),
        { supportsReasoning: true, supportEfforts: ["low", "high", "max"] },
        DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
      );
      // Every pi level that maps onto a server-supported effort survives:
      // `minimal` and `low` both map to effort "low", `medium`/`high` to
      // "high", `xhigh`/`max` to "max". The constraint is on EFFORTS, not on
      // the number of pi levels.
      assert.deepEqual(result.thinkingLevelMap, {
        off: "off", minimal: "low", low: "low", medium: "high", high: "high", xhigh: "max", max: "max",
      });
    });
    assert.deepEqual(warnings, []);
  });

  it("stays silent for a NON-reasoning model, which legitimately has no levels", () => {
    __resetMissingEffortWarnings();
    const warnings = captureWarnings(() => {
      applyKimiOAuthExtrasToModel(
        { ...reasoningModel(), id: "kimi-for-coding-highspeed" },
        { supportsReasoning: false },
        DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
      );
    });
    assert.deepEqual(warnings, []);
  });
});
