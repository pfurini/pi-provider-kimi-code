import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

import { buildMoonshotFetchTool } from "../src/tools/moonshot.ts";

function renderText(component: { render: (width: number) => string[] }): string {
  return component.render(80).join("\n");
}

// Fake ctx = { modelRegistry } (plan PR 7, WS-G item 1): only getProviderAuth
// is exercised by resolveToolAuth, so the fake registry needs nothing else.
function fakeCtx(
  getProviderAuth: (
    providerId: string,
    options?: { forceOAuthRefresh?: boolean; rejectedAccessToken?: string },
  ) => Promise<{ auth: { headers?: { Authorization?: string }; apiKey?: string }; source: string }>,
): ExtensionContext {
  return { modelRegistry: { getProviderAuth } } as unknown as ExtensionContext;
}

describe("moonshot_fetch", () => {
  it("posts the expected URL, headers, and body, then maps content", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response("# Example\n\nFetched page", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    };
    const tool = buildMoonshotFetchTool({
      deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.kimi.com/coding/v1/fetch");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(
      (calls[0].init.headers as Record<string, string>).Authorization,
      "Bearer oauth-token",
    );
    assert.equal((calls[0].init.headers as Record<string, string>).Accept, "text/markdown");
    assert.equal(
      (calls[0].init.headers as Record<string, string>)["X-Msh-Tool-Call-Id"],
      "tool-call-2",
    );
    assert.deepEqual(JSON.parse(calls[0].init.body as string), {
      url: "https://example.com/page",
    });
    assert.deepEqual(result.details, {
      url: "https://example.com/page",
      content: "# Example\n\nFetched page",
    });
  });

  it("uses KIMI_CODE_BASE_URL when provided", async () => {
    const original = process.env.KIMI_CODE_BASE_URL;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response("Fetched content", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    };

    try {
      process.env.KIMI_CODE_BASE_URL = "https://proxy.example.com/kimi/v1";
      const tool = buildMoonshotFetchTool({
        deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
      });

      await tool.execute(
        "tool-call-2",
        { url: "https://example.com/page" },
        undefined,
        undefined,
        undefined as never,
      );
    } finally {
      if (original === undefined) delete process.env.KIMI_CODE_BASE_URL;
      else process.env.KIMI_CODE_BASE_URL = original;
    }

    assert.equal(calls[0].url, "https://proxy.example.com/kimi/v1/fetch");
  });

  it("refreshes OAuth credentials once on 401 and retries the fetch", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (calls.length === 1) return new Response("unauthorized", { status: 401 });
      return new Response("Fetched content", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    };
    const refreshes: string[] = [];
    const tool = buildMoonshotFetchTool({
      deps: {
        fetch: mockFetch,
        getAccessToken: async () => "stale-token",
        refreshAccessToken: async (token) => {
          refreshes.push(token);
          return "fresh-token";
        },
      },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(calls.length, 2);
    assert.deepEqual(refreshes, ["stale-token"]);
    assert.equal(
      (calls[0].init.headers as Record<string, string>).Authorization,
      "Bearer stale-token",
    );
    assert.equal(
      (calls[1].init.headers as Record<string, string>).Authorization,
      "Bearer fresh-token",
    );
    assert.deepEqual(result.details, {
      url: "https://example.com/page",
      content: "Fetched content",
    });
  });

  it("regression: prompts for login when token refresh cannot recover from 401", async () => {
    const tool = buildMoonshotFetchTool({
      deps: {
        fetch: async () => new Response("expired", { status: 401 }),
        getAccessToken: async () => "revoked-token",
        refreshAccessToken: async () => null,
      },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(
      result.content[0]?.type === "text" ? result.content[0].text : "",
      "Moonshot fetch failed: Kimi Code authorization is no longer valid. Sign in again with /login kimi-coding.",
    );
  });

  it("regression: prompts for login when the post-refresh retry also 401s (second 401)", async () => {
    let fetchCalls = 0;
    const tool = buildMoonshotFetchTool({
      deps: {
        fetch: async () => {
          fetchCalls++;
          return new Response("still unauthorized", { status: 401 });
        },
        getAccessToken: async () => "stale-token",
        // Returns a DIFFERENT token so the forced-refresh retry actually
        // fires (common.ts:249-251's "refresh returned the same token"
        // short-circuit must not be what discriminates this test).
        refreshAccessToken: async () => "fresh-token",
      },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(fetchCalls, 2, "one initial request plus one post-refresh retry");
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.equal(
      text,
      "Moonshot fetch failed: Kimi Code authorization is no longer valid. Sign in again with /login kimi-coding.",
    );
    assert.doesNotMatch(text, /still unauthorized/);
  });

  it("returns an error result when OAuth credentials are missing", async () => {
    const tool = buildMoonshotFetchTool({
      deps: {
        fetch: (() => {
          throw new Error("fetch should not be called");
        }) as typeof fetch,
        getAccessToken: async () => null,
      },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.match(
      result.content[0].type === "text" ? result.content[0].text : "",
      /\/login kimi-coding/,
    );
  });

  it("403 is auth-class but never refreshed: surfaces the real reason, not just a login prompt (plan PR 3, WS-D item 3)", async () => {
    let callCount = 0;
    const tool = buildMoonshotFetchTool({
      deps: {
        fetch: (async () => {
          callCount += 1;
          // A real Moonshot fetch 403: a content-safety block, not a
          // credential problem. The old behavior (classify → always throw
          // "login again") would mislead the user here.
          return new Response(
            JSON.stringify({
              error: { type: "security_risk", message: "This URL poses a security risk." },
            }),
            { status: 403 },
          );
        }) as typeof fetch,
        getAccessToken: async () => "oauth-token",
        refreshAccessToken: async () => {
          throw new Error("403 must never trigger a refresh");
        },
      },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(callCount, 1);
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    assert.match(text, /security_risk/, "the real reason must survive, not just a login prompt");
    assert.match(text, /\/login kimi-coding/, "still offers /login as a fallback suggestion");
  });

  it("returns an error result without retrying local fetch on other non-2xx responses", async () => {
    let callCount = 0;
    const tool = buildMoonshotFetchTool({
      deps: {
        fetch: (async () => {
          callCount += 1;
          return new Response("server error", { status: 500 });
        }) as typeof fetch,
        getAccessToken: async () => "oauth-token",
      },
    });

    const result = await tool.execute(
      "tool-call-2",
      { url: "https://example.com/page" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(callCount, 1);
    assert.match(
      result.content[0].type === "text" ? result.content[0].text : "",
      /500 server error/,
    );
  });

  it("truncates long 403 error output to the render width", () => {
    const tool = buildMoonshotFetchTool();
    const component = tool.renderResult!(
      {
        content: [
          {
            type: "text",
            text: 'Moonshot fetch failed: 403 {"error":{"type":"security_risk","message":"We consider the current URL poses a security risk and are unable to provide fetch service at this time."}}',
          },
        ],
        details: undefined,
      },
      { expanded: false, isPartial: false },
      undefined as never,
      undefined as never,
    );

    const lines = component.render(80);
    assert.ok(lines.every((line) => visibleWidth(line) <= 80));
  });

  it("renders collapsed fetch content by default", () => {
    const tool = buildMoonshotFetchTool();
    const component = tool.renderResult!(
      {
        content: [{ type: "text", text: "Fetched content" }],
        details: { url: "https://example.com/page", content: "Fetched content" },
      },
      { expanded: false, isPartial: false },
      undefined as never,
      undefined as never,
    );

    assert.equal(
      renderText(component),
      "moonshot_fetch fetched https://example.com/page (15 chars)",
    );
  });

  it("can render fetch content expanded by default when configured", () => {
    const tool = buildMoonshotFetchTool({ defaultCollapsed: false });
    const component = tool.renderResult!(
      {
        content: [{ type: "text", text: "Fetched content" }],
        details: { url: "https://example.com/page", content: "Fetched content" },
      },
      { expanded: false, isPartial: false },
      undefined as never,
      undefined as never,
    );

    assert.equal(renderText(component), "Fetched content");
  });
});

describe("moonshot_fetch: per-call auth via ctx (plan PR 7, WS-G item 1)", () => {
  it("default auth: resolves the provider OAuth bearer via ctx.modelRegistry using the subscription-tool purpose", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls.push({ init: init ?? {} });
      return new Response("fetched", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    };
    const authCalls: string[] = [];
    const tool = buildMoonshotFetchTool({ deps: { fetch: mockFetch } });
    const ctx = fakeCtx(async (providerId) => {
      authCalls.push(providerId);
      return { auth: { headers: { Authorization: "Bearer ctx-bearer" } }, source: "OAuth" };
    });

    await tool.execute("tool-call-3", { url: "https://example.com" }, undefined, undefined, ctx);

    assert.deepEqual(authCalls, ["kimi-coding"]);
    assert.equal(
      (calls[0].init.headers as Record<string, string>).Authorization,
      "Bearer ctx-bearer",
    );
  });

  it("service.baseUrl overrides the fetch endpoint", async () => {
    const calls: Array<{ url: string }> = [];
    const mockFetch: typeof fetch = async (input) => {
      calls.push({ url: String(input) });
      return new Response("fetched", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    };
    const tool = buildMoonshotFetchTool({
      deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
      service: { baseUrl: "https://svc/" },
    });

    await tool.execute(
      "tool-call-3",
      { url: "https://example.com" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(calls[0].url, "https://svc/fetch");
  });

  it('authRef "<name>": resolves via ctx.modelRegistry.getProviderAuth(name); a 401 there never force-refreshes it', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls++;
      return new Response("unauthorized", { status: 401 });
    };
    const authCalls: Array<{ providerId: string; forced?: boolean }> = [];
    const tool = buildMoonshotFetchTool({
      deps: { fetch: mockFetch },
      service: { authRef: "other-provider" },
    });
    const ctx = fakeCtx(async (providerId, options) => {
      authCalls.push({ providerId, forced: options?.forceOAuthRefresh });
      return { auth: { apiKey: "named-key" }, source: "API key" };
    });

    const result = await tool.execute(
      "tool-call-3",
      { url: "https://example.com" },
      undefined,
      undefined,
      ctx,
    );

    assert.equal(fetchCalls, 1, "no retry on the named-authRef override path");
    assert.deepEqual(authCalls, [{ providerId: "other-provider", forced: undefined }]);
    assert.match(
      result.content[0]?.type === "text" ? result.content[0].text : "",
      /login kimi-coding/,
    );
  });
});
