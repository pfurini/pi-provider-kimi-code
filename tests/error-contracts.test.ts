/**
 * Plan PR 3 (WS-D item 3/5, §10 line 978; DoD lines 1025-1026): forced
 * 401 refresh through Pi's getProviderAuth, and the pure Kimi
 * response-error classifier that decides which statuses refresh, which are
 * auth-class-but-not-refreshed, and which are a deterministic quota
 * exhaustion that must never retry.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  KIMI_LOGIN_REQUIRED_MESSAGE,
  KimiQuotaExhaustedError,
  classifyKimiResponseError,
  forceRefreshKimiAuth,
} from "../src/auth.ts";
import { fetchWithAuthRetry } from "../src/tools/common.ts";
import { applyKimiPayloadMutations, type JsonRecord, uploadKimiFile } from "../src/payload.ts";

describe("classifyKimiResponseError", () => {
  it("classifies 401 as auth-refresh", () => {
    assert.equal(classifyKimiResponseError(401, undefined), "auth-refresh");
  });

  it("classifies 402 and 403 as auth-no-refresh", () => {
    assert.equal(classifyKimiResponseError(402, undefined), "auth-no-refresh");
    assert.equal(classifyKimiResponseError(403, undefined), "auth-no-refresh");
  });

  it("classifies a 429 with the Moonshot quota-exhausted shape as quota-exhausted", () => {
    assert.equal(
      classifyKimiResponseError(429, { error: { type: "exceeded_current_quota_error" } }),
      "quota-exhausted",
    );
    assert.equal(
      classifyKimiResponseError(429, { type: "exceeded_current_quota_error" }),
      "quota-exhausted",
    );
    assert.equal(
      classifyKimiResponseError(429, {
        error: { error: { type: "exceeded_current_quota_error" } },
      }),
      "quota-exhausted",
    );
  });

  it("classifies a 429 with billing-wording (flattened body) as quota-exhausted", () => {
    // The vendored classifyKimiQuotaError (kimi-errors.ts) adds message-wording
    // detection for gateways that flatten the structured body to text.
    assert.equal(
      classifyKimiResponseError(429, {
        error: {
          message: "You exceeded your current token quota: please check your account balance",
        },
      }),
      "quota-exhausted",
    );
    assert.equal(
      classifyKimiResponseError(429, {
        error: {
          message:
            "Your account is suspended due to insufficient balance, please recharge your account",
        },
      }),
      "quota-exhausted",
    );
  });

  it("classifies a plain 429 (no quota shape) as retryable", () => {
    assert.equal(classifyKimiResponseError(429, undefined), "retryable");
    assert.equal(classifyKimiResponseError(429, { error: { type: "rate_limit" } }), "retryable");
    // A transient per-minute throttle mentioning "quota" must NOT read as
    // exhaustion (the vendored patterns are anchored to billing wording).
    assert.equal(
      classifyKimiResponseError(429, { error: { message: "token quota per minute exceeded" } }),
      "retryable",
    );
  });

  it("classifies 5xx statuses as retryable", () => {
    for (const status of [500, 502, 503, 504]) {
      assert.equal(classifyKimiResponseError(status, undefined), "retryable");
    }
  });

  it("classifies an unrecognized status as other", () => {
    assert.equal(classifyKimiResponseError(418, undefined), "other");
  });
});

// A fake registry that models the fork's rejectedAccessToken short-circuit
// (resolve.js:74-118): forced refresh only actually rotates when the caller's
// rejectedAccessToken still matches the stored token; a peer's already-newer
// token short-circuits without a second network refresh. Serialized through a
// queue the way Pi's CredentialStore.modify serializes concurrent callers.
class FakeOAuthRegistry {
  private token = "tok-0";
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  refreshNetworkCalls = 0;

  async getProviderAuth(
    _provider: string,
    options?: { forceOAuthRefresh?: boolean; rejectedAccessToken?: string; signal?: AbortSignal },
  ): Promise<{ auth: { headers: { Authorization: string } }; source: string }> {
    options?.signal?.throwIfAborted();
    if (!options?.forceOAuthRefresh) {
      return { auth: { headers: { Authorization: `Bearer ${this.token}` } }, source: "OAuth" };
    }
    const run = this.queue.then(async () => {
      options.signal?.throwIfAborted();
      if (options.rejectedAccessToken !== this.token) {
        return this.token; // another caller already rotated it — short-circuit
      }
      this.refreshNetworkCalls++;
      this.generation++;
      this.token = `tok-${this.generation}`;
      return this.token;
    });
    this.queue = run.catch(() => undefined);
    const token = await run;
    return { auth: { headers: { Authorization: `Bearer ${token}` } }, source: "OAuth" };
  }
}

describe("forceRefreshKimiAuth", () => {
  it("returns null with no registry or an empty rejected token", async () => {
    assert.equal(await forceRefreshKimiAuth(undefined, "tok"), null);
    assert.equal(await forceRefreshKimiAuth(new FakeOAuthRegistry(), ""), null);
  });

  it("returns the rotated token when the rejected token still matches the store", async () => {
    const registry = new FakeOAuthRegistry();
    const refreshed = await forceRefreshKimiAuth(registry, "tok-0");
    assert.equal(refreshed, "tok-1");
    assert.equal(registry.refreshNetworkCalls, 1);
  });

  it("concurrent 401s against the same stale token collapse into exactly one refresh", async () => {
    const registry = new FakeOAuthRegistry();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => forceRefreshKimiAuth(registry, "tok-0")),
    );
    assert.equal(
      registry.refreshNetworkCalls,
      1,
      "exactly one network refresh for 5 concurrent 401s",
    );
    for (const result of results) assert.equal(result, "tok-1");
  });

  it("cancellation while waiting for another refresh returns null, no retry", async () => {
    const registry = new FakeOAuthRegistry();
    const controller = new AbortController();
    controller.abort();
    const result = await forceRefreshKimiAuth(registry, "tok-0", { signal: controller.signal });
    assert.equal(result, null);
    assert.equal(registry.refreshNetworkCalls, 0);
  });

  it("returns null when the store still holds the same rejected token (refresh yielded nothing new)", async () => {
    const registry = {
      async getProviderAuth() {
        return { auth: { headers: { Authorization: "Bearer tok-0" } }, source: "OAuth" };
      },
    };
    const result = await forceRefreshKimiAuth(registry, "tok-0");
    assert.equal(result, null);
  });
});

describe("fetchWithAuthRetry (shared retry helper, src/tools/common.ts)", () => {
  it("401: drains the response body, forces one refresh, retries once", async () => {
    const unauthorized = new Response(
      JSON.stringify({ error: { type: "invalid_authentication_error" } }),
      {
        status: 401,
      },
    );
    const refreshCalls: string[] = [];
    let requestCalls = 0;
    const response = await fetchWithAuthRetry(
      "stale-token",
      async (token) => {
        requestCalls++;
        if (requestCalls === 1) {
          assert.equal(token, "stale-token");
          return unauthorized;
        }
        assert.equal(token, "fresh-token");
        return new Response("ok", { status: 200 });
      },
      async (token) => {
        refreshCalls.push(token);
        return "fresh-token";
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(refreshCalls, ["stale-token"]);
    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained before the retry, no dangling stream",
    );
  });

  it("401: throws the login-required message when refresh does not yield a new token", async () => {
    await assert.rejects(
      () =>
        fetchWithAuthRetry(
          "stale-token",
          async () => new Response("unauthorized", { status: 401 }),
          async () => null,
        ),
      new RegExp(KIMI_LOGIN_REQUIRED_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  });

  it("401: throws the login-required message immediately when no refresh callback is supplied (plan PR 7, [services] authRef override paths)", async () => {
    let requestCalls = 0;
    await assert.rejects(
      () =>
        fetchWithAuthRetry("stale-token", async () => {
          requestCalls++;
          return new Response("unauthorized", { status: 401 });
        }),
      new RegExp(KIMI_LOGIN_REQUIRED_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    assert.equal(requestCalls, 1, "no retry attempt without a refresh callback");
  });

  it("402 and 403: auth-class but never refreshed", async () => {
    for (const status of [402, 403]) {
      let refreshCalls = 0;
      await assert.rejects(() =>
        fetchWithAuthRetry(
          "token",
          async () => new Response("no", { status }),
          async () => {
            refreshCalls++;
            return "should-not-be-used";
          },
        ),
      );
      assert.equal(refreshCalls, 0, `status ${status} must never trigger a refresh`);
    }
  });

  it("quota-exhausted 429: throws KimiQuotaExhaustedError, never retries", async () => {
    let requestCalls = 0;
    await assert.rejects(
      () =>
        fetchWithAuthRetry(
          "token",
          async () => {
            requestCalls++;
            return new Response(
              JSON.stringify({ error: { type: "exceeded_current_quota_error" } }),
              {
                status: 429,
              },
            );
          },
          async () => "unused",
        ),
      (error: unknown) => error instanceof KimiQuotaExhaustedError,
    );
    assert.equal(requestCalls, 1, "quota exhaustion must not retry");
  });

  it("generic 429 (no quota shape): classified retryable, no forced refresh, response returned as-is", async () => {
    let refreshCalls = 0;
    const response = await fetchWithAuthRetry(
      "token",
      async () => new Response(JSON.stringify({ error: { type: "rate_limit" } }), { status: 429 }),
      async () => {
        refreshCalls++;
        return "unused";
      },
    );
    assert.equal(response.status, 429);
    assert.equal(refreshCalls, 0, "a generic 429 must not force a refresh");
  });
});

// A real 2x2 PNG data URL: the image gate refuses non-image bytes before upload,
// so this abort test must carry a genuine (canonical) image so control reaches
// the upload stage where the abort fires.
const ABORT_PNG_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWM0TjvznwEImBigAAAj3wJoZVlOTgAAAABJRU5ErkJggg==";

describe("abort during upload ⇒ no cache write and no subsequent chat request", () => {
  it("uploadKimiFile rejects on an already-aborted signal without issuing a request", async () => {
    let fetchCalls = 0;
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(() =>
      uploadKimiFile("token", "image/png", "aGVsbG8=", 0, {
        fetch: (async () => {
          fetchCalls++;
          return new Response("unreachable", { status: 200 });
        }) as typeof fetch,
        refreshAccessToken: async () => null,
        signal: controller.signal,
      }),
    );
    assert.equal(fetchCalls, 0, "an already-aborted upload must never reach the network");
  });

  it("applyKimiPayloadMutations propagates the abort — no cache write, caller never sends the request", async () => {
    // WS-F: the upload cache is caller-owned. Share one Map across both calls so
    // "same cache scope" still means the second attempt sees whatever the first
    // wrote (here: nothing, because the first aborted).
    const uploadCache = new Map<string, string>();
    const controller = new AbortController();
    controller.abort();
    const upload = async () => {
      controller.signal.throwIfAborted();
      return "ms://should-not-happen";
    };

    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: ABORT_PNG_URL } }],
        },
      ],
    };

    await assert.rejects(() =>
      applyKimiPayloadMutations(payload, {
        api: "openai-completions",
        upload,
        uploadCacheScope: "abort-test",
        uploadCache,
        cacheRetention: "short",
        modelConfig: {
          reasoning: false,
          input: ["text"],
          contextWindow: 1024,
          maxTokens: 128,
          generation: {},
          reasoningMap: {},
          thinkingKeep: null,
        },
      }),
    );

    // The payload's data URL was never replaced — proves the transform never
    // reached the point of trusting a successful upload.
    const content = (payload.messages as JsonRecord[])[0]?.content as JsonRecord[];
    const imageUrl = content[0]?.image_url as JsonRecord;
    assert.equal(imageUrl.url, ABORT_PNG_URL);

    // Re-running with a working uploader on the same cache scope proves
    // nothing was cached from the aborted attempt.
    let secondInvocations = 0;
    const workingUpload = async () => {
      secondInvocations++;
      return "ms://second-attempt";
    };
    const secondPayload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: ABORT_PNG_URL } }],
        },
      ],
    };
    await applyKimiPayloadMutations(secondPayload, {
      api: "openai-completions",
      upload: workingUpload,
      uploadCacheScope: "abort-test",
      uploadCache,
      cacheRetention: "short",
      modelConfig: {
        reasoning: false,
        input: ["text"],
        contextWindow: 1024,
        maxTokens: 128,
        generation: {},
        reasoningMap: {},
        thinkingKeep: null,
      },
    });
    assert.equal(
      secondInvocations,
      1,
      "the aborted attempt must not have populated the upload cache",
    );
  });
});
