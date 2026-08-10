import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

import type { Api, Model } from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";

import {
  buildKimiUsageUrl,
  fetchKimiUsageSnapshot,
  formatResetTime,
  formatUsageRow,
  parseUsageRow,
  parseUsageSummary,
} from "../src/usage.ts";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { buildOverrideModels } from "../src/models.ts";
import { createKimiStreamSimple } from "../src/stream.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

const SHANGHAI = "Asia/Shanghai";
const NOW = new Date("2026-05-18T04:00:00Z");

describe("buildKimiUsageUrl", () => {
  it("uses /usages under v1 base URLs", () => {
    assert.equal(
      buildKimiUsageUrl("https://api.kimi.com/coding/v1"),
      "https://api.kimi.com/coding/v1/usages",
    );
    assert.equal(
      buildKimiUsageUrl("https://proxy.example/kimi/v1/"),
      "https://proxy.example/kimi/v1/usages",
    );
  });

  it("adds /v1/usages under non-v1 base URLs", () => {
    assert.equal(
      buildKimiUsageUrl("https://api.kimi.com/coding"),
      "https://api.kimi.com/coding/v1/usages",
    );
    assert.equal(
      buildKimiUsageUrl("https://proxy.example/kimi"),
      "https://proxy.example/kimi/v1/usages",
    );
  });
});

describe("fetchKimiUsageSnapshot", () => {
  it("bounds OAuth refresh by the usage timeout", { timeout: 1000 }, async () => {
    const originalFetch = globalThis.fetch;
    let refreshStarted = false;
    let refreshAborted = false;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/usages")) return new Response("unauthorized", { status: 401 });
      throw new Error(`unexpected request: ${url}`);
    };
    // A registry whose forced getProviderAuth never resolves until the
    // caller's signal aborts — models Pi's own refresh taking longer than
    // the usage-fetch timeout should allow.
    const registry = {
      async getProviderAuth(
        _provider: string,
        options?: { forceOAuthRefresh?: boolean; signal?: AbortSignal },
      ): Promise<never> {
        if (options?.forceOAuthRefresh) refreshStarted = true;
        return new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            refreshAborted = true;
            reject(options.signal?.reason);
          });
        });
      },
    };

    try {
      const snapshot = await fetchKimiUsageSnapshot({
        timeoutMs: 10,
        token: "stale-token",
        registry,
      });
      assert.equal(refreshStarted && !refreshAborted, false);
      assert.match(snapshot.summary, /^Usage: fetch failed/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("drains the 401 response body before forcing a refresh and retrying (WS-D item 3)", async () => {
    const originalFetch = globalThis.fetch;
    const unauthorized = new Response("unauthorized", { status: 401 });
    let callCount = 0;
    globalThis.fetch = async () => {
      callCount++;
      if (callCount === 1) return unauthorized;
      return new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const registry = {
      async getProviderAuth() {
        return { auth: { headers: { Authorization: "Bearer fresh-token" } }, source: "OAuth" };
      },
    };

    try {
      await fetchKimiUsageSnapshot({ token: "stale-token", registry });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(callCount, 2);
    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained before the retry, no dangling stream",
    );
  });

  it("drains the 401 response body even when the refresh does not yield a new token", async () => {
    const originalFetch = globalThis.fetch;
    const unauthorized = new Response("unauthorized", { status: 401 });
    globalThis.fetch = async () => unauthorized;
    const registry = {
      async getProviderAuth() {
        // Forced refresh keeps returning the same (already-rejected) token.
        return { auth: { headers: { Authorization: "Bearer stale-token" } }, source: "OAuth" };
      },
    };

    try {
      const snapshot = await fetchKimiUsageSnapshot({ token: "stale-token", registry });
      assert.equal(snapshot.summary, "Usage: fetch failed (401)");
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained even when the refresh does not rotate the credential",
    );
  });

  it("drains the 401 response body even when refreshOnUnauthorized is false", async () => {
    const originalFetch = globalThis.fetch;
    const unauthorized = new Response("unauthorized", { status: 401 });
    globalThis.fetch = async () => unauthorized;

    try {
      const snapshot = await fetchKimiUsageSnapshot({
        token: "stale-token",
        refreshOnUnauthorized: false,
      });
      assert.equal(snapshot.summary, "Usage: fetch failed (401)");
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(
      unauthorized.bodyUsed,
      true,
      "the 401 body must be drained even when a refresh is not attempted at all",
    );
  });
});

describe("parseUsageSummary", () => {
  it("formats weekly usage and limit details", () => {
    const summary = parseUsageSummary(
      {
        user: { membership: { level: "LEVEL_ADVANCED" } },
        usage: {
          name: "Weekly requests",
          limit: 100,
          used: 25,
          resetTime: "2026-05-19T04:12:48Z",
        },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: 10, remaining: 3 },
          },
          { title: "Daily", limit: 5, used: 6, reset_at: "2026-05-18T08:00:00Z" },
        ],
      },
      { now: NOW, timeZone: SHANGHAI },
    );

    const lines = summary.split("\n");
    assert.equal(lines[0], "Current week");
    assert.match(lines[1], /^████████████▌ {37} 25% used$/);
    assert.equal(lines[2], "Resets May 19 at 12:12pm (Asia/Shanghai)");
    assert.equal(lines[3], "");
    assert.equal(lines[4], "Current 5h window");
    assert.match(lines[5], /^███████████████████████████████████ {15} 70% used$/);
    assert.deepEqual(lines.slice(6), [
      "",
      "Daily",
      "██████████████████████████████████████████████████ 100% used",
      "Resets 4:00pm (Asia/Shanghai)",
    ]);
  });

  it("formats Extra Usage balance and monthly spending", () => {
    const summary = parseUsageSummary({
      boosterWallet: {
        balance: {
          type: "BOOSTER",
          amount: "20000000000",
          amountLeft: "10000000000",
        },
        monthlyChargeLimitEnabled: true,
        monthlyChargeLimit: { currency: "USD", priceInCents: "20000" },
        monthlyUsed: { currency: "USD", priceInCents: "5000" },
      },
    });

    assert.deepEqual(summary.split("\n"), [
      "Extra Usage",
      "████████████▌                                      25% used",
      "Used this month: $50.00",
      "Monthly limit: $200.00",
      "Balance: $100.00",
    ]);
  });

  it("shows depleted Extra Usage wallets with a zero balance", () => {
    const summary = parseUsageSummary({
      boosterWallet: {
        balance: {
          type: "BOOSTER",
          amount: "0",
          amountLeft: "0",
        },
        monthlyChargeLimitEnabled: true,
        monthlyChargeLimit: { currency: "USD", priceInCents: "20000" },
        monthlyUsed: { currency: "USD", priceInCents: "20000" },
      },
    });

    assert.deepEqual(summary.split("\n"), [
      "Extra Usage",
      "██████████████████████████████████████████████████ 100% used",
      "Used this month: $200.00",
      "Monthly limit: $200.00",
      "Balance: $0.00",
    ]);
  });

  it("preserves fixed-point cents above JavaScript's safe integer range", () => {
    const summary = parseUsageSummary({
      boosterWallet: {
        balance: {
          type: "BOOSTER",
          amount: "9007199255499999",
          amountLeft: "9007199255499999",
        },
      },
    });

    assert.match(summary, /Balance: \$90071992\.55$/);
  });

  it("formats limits-only payloads without a leading blank and normalizes window units", () => {
    const summary = parseUsageSummary({
      limits: [
        {
          window: { duration: 300, timeUnit: "time_unit_minute" },
          detail: { limit: 10, remaining: 3 },
        },
      ],
    });

    assert.match(summary, /^Current 5h window\n███████████████████████████████████\s+70% used$/);
  });

  it("formats day- and week-based limit windows", () => {
    const summary = parseUsageSummary({
      limits: [
        {
          window: { duration: 1, timeUnit: "TIME_UNIT_DAY" },
          detail: { limit: 50, used: 10 },
        },
        {
          window: { duration: 2, timeUnit: "TIME_UNIT_WEEK" },
          detail: { limit: 200, used: 40 },
        },
      ],
    });

    assert.match(summary, /^Current 1d window/);
    assert.match(summary, /Current 2w window/);
  });

  it("reports unavailable and empty payloads with existing messages", () => {
    assert.equal(parseUsageSummary(null), "Usage: unavailable");
    assert.equal(parseUsageSummary([]), "Usage: unavailable");
    assert.equal(parseUsageSummary({}), "Usage: no usage data");
  });
});

describe("parseUsageRow", () => {
  it("derives used value from remaining when used is absent", () => {
    assert.deepEqual(parseUsageRow({ title: "Window", limit: "20", remaining: "8" }, "Fallback"), {
      label: "Window",
      used: 12,
      limit: 20,
    });
  });

  it("parses reset time aliases", () => {
    assert.deepEqual(
      parseUsageRow({ limit: "20", used: "8", reset_at: "2026-05-19T04:12:48Z" }, "Fallback"),
      {
        label: "Fallback",
        used: 8,
        limit: 20,
        resetTime: "2026-05-19T04:12:48Z",
      },
    );
  });

  it("returns null when neither limit nor used can be parsed", () => {
    assert.equal(parseUsageRow({ name: "Empty" }, "Fallback"), null);
  });
});

describe("formatUsageRow", () => {
  it("formats rows without a positive limit as used-only", () => {
    assert.equal(formatUsageRow({ label: "Tokens", used: 12, limit: 0 }), "Tokens\n12 used");
  });

  it("caps usage at the row limit", () => {
    assert.equal(
      formatUsageRow({ label: "Weekly", used: 110, limit: 100 }),
      ["Weekly", "██████████████████████████████████████████████████ 100% used"].join("\n"),
    );
  });

  it("formats reset timestamps in the selected timezone", () => {
    assert.equal(
      formatResetTime("2026-05-19T04:12:48Z", { now: NOW, timeZone: SHANGHAI }),
      "May 19 at 12:12pm (Asia/Shanghai)",
    );
    assert.equal(
      formatResetTime("2026-05-18T08:00:00Z", { now: NOW, timeZone: SHANGHAI }),
      "4:00pm (Asia/Shanghai)",
    );
    assert.equal(
      formatResetTime(1_779_163_968, { now: NOW, timeZone: SHANGHAI }),
      "May 19 at 12:12pm (Asia/Shanghai)",
    );
  });
});

// =============================================================================
// Offline contract test: streamed token usage arriving at choices[0].usage
// (wire-contract test gap; §4.4 Verify row, plan line 272 — "Usage may arrive
// at choices[0].usage"). This is distinct from every test above, which covers
// the /usages HTTP snapshot endpoint; this covers the SSE-streamed per-turn
// token usage on the AssistantMessage the package's stream path returns.
//
// The fallback that captures choice-level usage is owned entirely by the
// fork parser (.pi-fork/checkout/packages/ai/src/api/openai-completions.ts:
// "Fallback: some providers (e.g., Moonshot) return usage in choice.usage
// instead of the standard chunk.usage", guarded by `if (!chunk.usage &&
// choice.usage)`), mirroring the upstream kimi-code oracle's Kimi-specific
// usage row (kimi.ts:244-257 @ pin 7c919f0376c0331d0d057ef3643c7adcc2c55802).
// It is otherwise covered only by opt-in live E2E, so a fork sync that
// regresses this fallback would pass this package's offline suite silently.
// This test drives the real package stream path (createKimiStreamSimple)
// against a scripted SSE response so a future fork regression fails CI here.
describe("offline contract: usage captured from choices[0].usage (wire-contract, §4.4 line 272)", () => {
  let overrideModel: Model<Api>;

  before(() => {
    const models = buildOverrideModels(
      kimiCodingProvider().getModels(),
      {},
      DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
    );
    const model = models.find((m) => m.id === "kimi-for-coding") ?? models[0];
    assert.ok(model, "expected an override model");
    overrideModel = model;
  });

  function makeState(): KimiRuntimeState {
    return {
      cwd: "/tmp/kimi-usage-contract",
      config: { ...DEFAULT_KIMI_CODE_CONFIG },
      resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
      modelExtras: {},
      projectTrusted: false,
      uploadCache: new Map(),
      schemaCache: createToolSchemaCache(),
      registersProvider: false,
    };
  }

  // Scripted response: a role/text delta, then a chunk carrying usage ONLY at
  // choices[0].usage — critically, the chunk omits the top-level `usage` key
  // entirely (not null, not {}), since the fork's fallback is gated by
  // `!chunk.usage` and a present-but-empty object would still short-circuit
  // it and make this test pass for the wrong reason.
  function sseWithChoiceLevelUsage(): Response {
    const chunk = (body: Record<string, unknown>) =>
      `data: ${JSON.stringify({
        id: "c",
        object: "chat.completion.chunk",
        created: 1,
        model: "kimi",
        ...body,
      })}\n\n`;
    const body =
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] }) +
      chunk({
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "stop",
            usage: { prompt_tokens: 1234, completion_tokens: 567 },
          },
        ],
      }) +
      "data: [DONE]\n\n";
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  async function drainToDone(
    stream: AsyncIterable<{
      type: string;
      message?: { usage?: { input: number; output: number } };
    }>,
  ): Promise<{ input: number; output: number }> {
    for await (const event of stream) {
      if (event.type === "done") {
        assert.ok(event.message?.usage, "expected a usage field on the done event's message");
        return event.message.usage;
      }
    }
    throw new Error("stream ended without a done event");
  }

  it("captures usage from choices[0].usage when chunk.usage is absent", async () => {
    const state = makeState();
    const fetchStub: typeof fetch = async () => sseWithChoiceLevelUsage();

    const usage = await drainToDone(
      createKimiStreamSimple(state)(
        overrideModel,
        { messages: [] },
        { apiKey: "test-key", fetch: fetchStub },
      ),
    );

    // Exact distinctive values (not just > 0) so the test discriminates
    // "captured from choices[0].usage" from "something else zero-filled it".
    assert.equal(usage.input, 1234);
    assert.equal(usage.output, 567);
  });
});
