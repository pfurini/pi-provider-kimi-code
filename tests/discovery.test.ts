import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { DEFAULT_KIMI_MODEL_INPUT, getBaseUrl } from "../src/constants.ts";
import {
  applyKimiOAuthExtrasToModel,
  buildKimiModelFromConfig,
  buildKimiThinkingLevelMap,
  resolveKimiModelConfig,
} from "../src/models.ts";
import { discoverKimiModelMetadata, isOfficialKimiModelsUrl } from "../src/catalog.ts";
import { isKimiAuthErrorMessage } from "../src/auth.ts";
import type { Api, Model } from "@earendil-works/pi-ai";

type FetchCall = { url: string; init?: RequestInit };

function mockFetch(responder: (call: FetchCall) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const call: FetchCall = { url, init };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let mock: ReturnType<typeof mockFetch> | undefined;

afterEach(() => {
  mock?.restore();
  mock = undefined;
});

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

describe("discoverKimiModelMetadata", () => {
  it("returns empty when accessToken is missing", async () => {
    mock = mockFetch(() => jsonResponse({}));
    const result = await discoverKimiModelMetadata("");
    assert.deepEqual(result, {});
    assert.equal(mock.calls.length, 0);
  });

  it("hits /v1/models on the configured base URL with Bearer auth", async () => {
    mock = mockFetch(() =>
      jsonResponse({
        data: [{ id: "kimi-for-coding", display_name: "Kimi For Coding", context_length: 262144 }],
      }),
    );

    await discoverKimiModelMetadata("tok-1");

    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0]?.url, "https://api.kimi.com/coding/v1/models");
    const headers = mock.calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer tok-1");
  });

  // The refreshAccessToken option is now bound to forceRefreshKimiAuth
  // (index.ts, plan PR 3) rather than the deleted package-owned
  // refreshKimiAuthToken, but discoverKimiModelMetadata's own retry
  // contract — one retry on 401, with whatever callback the caller injects
  // — is unchanged, so it is exercised here with a plain fake callback.
  it("retries once with a refreshed token when the models endpoint returns 401", async () => {
    const unauthorized = jsonResponse({ error: { type: "invalid_authentication_error" } }, 401);
    mock = mockFetch((call) => {
      const headers = call.init?.headers as Record<string, string>;
      return headers.Authorization === "Bearer tok-new"
        ? jsonResponse({
            data: [
              { id: "kimi-for-coding", display_name: "Kimi For Coding", context_length: 262144 },
            ],
          })
        : unauthorized;
    });
    const refreshCalls: string[] = [];

    const result = await discoverKimiModelMetadata("tok-stale", {
      refreshAccessToken: async (token) => {
        refreshCalls.push(token);
        return "tok-new";
      },
    });

    assert.equal(result.wireModelId, "kimi-for-coding");
    assert.deepEqual(refreshCalls, ["tok-stale"]);
    assert.equal(mock.calls.length, 2);
    const retryHeaders = mock.calls[1]?.init?.headers as Record<string, string>;
    assert.equal(retryHeaders.Authorization, "Bearer tok-new");
    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained before the refresh + retry (WS-D item 3)",
    );
  });

  it("returns empty on 401 when no refreshAccessToken is provided", async () => {
    const unauthorized = jsonResponse({ error: { type: "invalid_authentication_error" } }, 401);
    mock = mockFetch(() => unauthorized);

    const result = await discoverKimiModelMetadata("tok-stale");

    assert.deepEqual(result, {});
    assert.equal(mock.calls.length, 1);
    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained even when there is no refresh callback to retry with",
    );
  });

  it("does not retry when refresh yields no new token", async () => {
    const unauthorized = jsonResponse({ error: { type: "invalid_authentication_error" } }, 401);
    mock = mockFetch(() => unauthorized);

    const result = await discoverKimiModelMetadata("tok-stale", {
      refreshAccessToken: async () => null,
    });

    assert.deepEqual(result, {});
    assert.equal(mock.calls.length, 1);
    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained even when the refresh does not yield a new token",
    );
  });

  it("does not retry when refresh returns the current token", async () => {
    const unauthorized = jsonResponse({ error: { type: "invalid_authentication_error" } }, 401);
    mock = mockFetch(() => unauthorized);

    const result = await discoverKimiModelMetadata("tok-stale", {
      refreshAccessToken: async () => "tok-stale",
    });

    assert.deepEqual(result, {});
    assert.equal(mock.calls.length, 1);
    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained even when the refresh returns the same (rejected) token",
    );
  });

  it("uses a fresh timeout controller for the request after a slow refresh", async () => {
    mock = mockFetch((call) => {
      const headers = call.init?.headers as Record<string, string>;
      if (headers.Authorization === "Bearer tok-stale") {
        return jsonResponse({ error: { type: "invalid_authentication_error" } }, 401);
      }
      assert.equal(call.init?.signal?.aborted, false);
      return jsonResponse({ data: [{ id: "kimi-for-coding" }] });
    });

    const result = await discoverKimiModelMetadata("tok-stale", {
      timeoutMs: 1,
      refreshAccessToken: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return "tok-new";
      },
    });

    assert.equal(result.wireModelId, "kimi-for-coding");
    assert.equal(mock.calls.length, 2);
  });

  it("retains metadata for every model returned by the catalog", async () => {
    mock = mockFetch(() =>
      jsonResponse({
        data: [
          {
            id: "kimi-for-coding",
            display_name: "Kimi For Coding",
            context_length: 262144,
            supports_reasoning: true,
            supports_image_in: true,
          },
          {
            id: "kimi-for-coding-highspeed",
            display_name: "Kimi For Coding High Speed",
            context_length: 524288,
            supports_reasoning: true,
            supports_video_in: true,
            protocol: "anthropic",
            think_efforts: {
              support: true,
              valid_efforts: ["low", "high"],
              default_effort: "high",
            },
          },
          {
            id: "k3",
            display_name: "k3",
            context_length: 1048576,
            supports_reasoning: true,
            supports_image_in: true,
            supports_video_in: true,
            supports_thinking_type: "only",
            think_efforts: {
              support: true,
              valid_efforts: ["max"],
              default_effort: "max",
            },
          },
        ],
      }),
    );

    const result = await discoverKimiModelMetadata("tok-1");
    assert.equal(result.wireModelId, "kimi-for-coding");
    assert.equal(result.modelDisplay, "Kimi For Coding");
    assert.equal(result.contextLength, 262144);
    assert.equal(result.supportsReasoning, true);
    assert.equal(result.supportsImageIn, true);
    assert.deepEqual(result.modelCatalog?.["kimi-for-coding-highspeed"], {
      wireModelId: "kimi-for-coding-highspeed",
      modelDisplay: "Kimi For Coding High Speed",
      contextLength: 524288,
      supportsReasoning: true,
      supportsVideoIn: true,
      protocol: "anthropic",
      supportEfforts: ["low", "high"],
      defaultEffort: "high",
    });
    assert.deepEqual(result.modelCatalog?.k3, {
      wireModelId: "k3",
      modelDisplay: "k3",
      contextLength: 1048576,
      supportsThinkingType: "only",
      supportsImageIn: true,
      supportsVideoIn: true,
      supportEfforts: ["max"],
      defaultEffort: "max",
    });
  });

  it("retains catalog models outside the original static set", async () => {
    mock = mockFetch(() =>
      jsonResponse({
        data: [{ id: "k2p7-beta", display_name: "Beta K2.7", context_length: 1048576 }],
      }),
    );

    const result = await discoverKimiModelMetadata("tok-1");
    assert.deepEqual(result.modelCatalog?.["k2p7-beta"], {
      wireModelId: "k2p7-beta",
      modelDisplay: "Beta K2.7",
      contextLength: 1048576,
    });
  });

  it("returns empty when the server replies non-2xx", async () => {
    mock = mockFetch(() => new Response("nope", { status: 401 }));
    const result = await discoverKimiModelMetadata("tok-1");
    assert.deepEqual(result, {});
  });

  it("returns empty when model discovery times out", async () => {
    mock = mockFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );

    const result = await discoverKimiModelMetadata("tok-1", { timeoutMs: 1 });
    assert.deepEqual(result, {});
  });

  it("returns empty when the response is malformed", async () => {
    mock = mockFetch(() => new Response("not json", { status: 200 }));
    const result = await discoverKimiModelMetadata("tok-1");
    assert.deepEqual(result, {});
  });

  it("returns empty when data is missing or empty", async () => {
    mock = mockFetch(() => jsonResponse({ data: [] }));
    const result = await discoverKimiModelMetadata("tok-1");
    assert.deepEqual(result, {});
  });

  it("parses supports_thinking_type and prefers it over supports_reasoning", async () => {
    mock = mockFetch(() =>
      jsonResponse({
        data: [
          {
            id: "kimi-for-coding",
            supports_thinking_type: "only",
            supports_reasoning: false,
          },
        ],
      }),
    );

    const result = await discoverKimiModelMetadata("tok-1");
    assert.equal(result.supportsThinkingType, "only");
    assert.equal(result.supportsReasoning, undefined);
  });

  it("falls back to supports_reasoning when supports_thinking_type is missing", async () => {
    mock = mockFetch(() =>
      jsonResponse({
        data: [{ id: "kimi-for-coding", supports_reasoning: true }],
      }),
    );

    const result = await discoverKimiModelMetadata("tok-1");
    assert.equal(result.supportsThinkingType, undefined);
    assert.equal(result.supportsReasoning, true);
  });

  it("ignores unknown supports_thinking_type values and falls back", async () => {
    mock = mockFetch(() =>
      jsonResponse({
        data: [
          { id: "kimi-for-coding", supports_thinking_type: "maybe", supports_reasoning: true },
        ],
      }),
    );

    const result = await discoverKimiModelMetadata("tok-1");
    assert.equal(result.supportsThinkingType, undefined);
    assert.equal(result.supportsReasoning, true);
  });

  it("marks a fresh standard-only catalog so unavailable models can be removed", async () => {
    mock = mockFetch(() => jsonResponse({ data: [{ id: "kimi-for-coding" }] }));
    const result = await discoverKimiModelMetadata("tok-1");
    assert.deepEqual(result, {
      wireModelId: "kimi-for-coding",
      modelCatalog: {
        "kimi-for-coding": { wireModelId: "kimi-for-coding" },
      },
      modelCatalogVersion: 1,
    });
  });

  it("does not trust a custom KIMI_CODE_BASE_URL as an entitlement catalog", async () => {
    process.env.KIMI_CODE_BASE_URL = "https://proxy.example.com/kimi";
    mock = mockFetch(() => jsonResponse({ data: [] }));

    assert.deepEqual(await discoverKimiModelMetadata("tok-1"), {});
    assert.equal(mock.calls.length, 0);
  });

  it("does not trust a custom KIMI_BASE_URL as an entitlement catalog", async () => {
    process.env.KIMI_BASE_URL = "https://official.example.com/kimi";
    mock = mockFetch(() => jsonResponse({ data: [] }));

    assert.deepEqual(await discoverKimiModelMetadata("tok-1"), {});
    assert.equal(mock.calls.length, 0);
  });

  it("accepts the canonical Kimi Code catalog URL", () => {
    assert.equal(isOfficialKimiModelsUrl("https://api.kimi.com/coding/v1/models"), true);
    assert.equal(isOfficialKimiModelsUrl("https://api.kimi.com/coding/models"), false);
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

  it("discoverKimiModelMetadata posts to the coding /v1/models endpoint with no protocol argument", async () => {
    mock = mockFetch(() => jsonResponse({ data: [{ id: "kimi-for-coding" }] }));
    await discoverKimiModelMetadata("tok-1", {});
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0]?.url, "https://api.kimi.com/coding/v1/models");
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
