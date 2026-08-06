import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { buildMoonshotSearchTool } from "../src/tools/moonshot.ts";
import { PI_PROVIDER_USER_AGENT } from "../src/identity-modes.ts";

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

describe("moonshot_search", () => {
  it("posts the expected URL, headers, and body, then maps search results", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({
          search_results: [
            {
              title: "Example",
              url: "https://example.com",
              snippet: "Example summary",
              date: "2026-07-10",
              site_name: "Example Site",
              ignored: "ignored",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const tool = buildMoonshotSearchTool({
      deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
    });

    const result = await tool.execute(
      "tool-call-1",
      { query: "kimi code" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.kimi.com/coding/v1/search");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(
      (calls[0].init.headers as Record<string, string>).Authorization,
      "Bearer oauth-token",
    );
    assert.equal(
      (calls[0].init.headers as Record<string, string>)["X-Msh-Tool-Call-Id"],
      "tool-call-1",
    );
    assert.deepEqual(JSON.parse(calls[0].init.body as string), {
      text_query: "kimi code",
    });
    assert.deepEqual(result.details, [
      {
        title: "Example",
        url: "https://example.com",
        snippet: "Example summary",
        date: "2026-07-10",
        siteName: "Example Site",
      },
    ]);
  });

  it("honors the D5 identity mode: native sends no X-Msh-* but keeps the tool-call id", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls.push({ init: init ?? {} });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const tool = buildMoonshotSearchTool({
      deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
      identityHeaders: "native",
    });

    await tool.execute("tool-call-2", { query: "q" }, undefined, undefined, undefined as never);

    const headers = calls[0].init.headers as Record<string, string>;
    // Identity is native → no X-Msh-* and no kimi UA on the search (fetch/search)
    // class; the tool-call protocol header stays regardless of mode.
    assert.equal(headers["X-Msh-Platform"], undefined);
    assert.equal(headers["User-Agent"], PI_PROVIDER_USER_AGENT);
    assert.equal(headers["X-Msh-Tool-Call-Id"], "tool-call-2");
  });

  it("uses KIMI_CODE_BASE_URL when provided", async () => {
    const original = process.env.KIMI_CODE_BASE_URL;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      process.env.KIMI_CODE_BASE_URL = "https://proxy.example.com/kimi";
      const tool = buildMoonshotSearchTool({
        deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
      });

      await tool.execute(
        "tool-call-1",
        { query: "kimi code" },
        undefined,
        undefined,
        undefined as never,
      );
    } finally {
      if (original === undefined) delete process.env.KIMI_CODE_BASE_URL;
      else process.env.KIMI_CODE_BASE_URL = original;
    }

    assert.equal(calls[0].url, "https://proxy.example.com/kimi/v1/search");
  });

  it("refreshes OAuth credentials once on 401 and retries the search", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (calls.length === 1) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const refreshes: string[] = [];
    const tool = buildMoonshotSearchTool({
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
      "tool-call-1",
      { query: "kimi code" },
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
    assert.deepEqual(result.details, []);
  });

  it("regression: prompts for login when token refresh cannot recover from 401", async () => {
    const tool = buildMoonshotSearchTool({
      deps: {
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                type: "invalid_authentication_error",
                message: "The API Key appears to be invalid or may have expired",
              },
            }),
            { status: 401 },
          ),
        getAccessToken: async () => "revoked-token",
        refreshAccessToken: async () => null,
      },
    });

    const result = await tool.execute(
      "tool-call-1",
      { query: "kimi code" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(
      result.content[0]?.type === "text" ? result.content[0].text : "",
      "Moonshot search failed: Kimi Code authorization is no longer valid. Sign in again with /login kimi-coding.",
    );
  });

  it("regression: prompts for login when the post-refresh retry also 401s (second 401)", async () => {
    let fetchCalls = 0;
    const tool = buildMoonshotSearchTool({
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
      "tool-call-1",
      { query: "kimi code" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.equal(fetchCalls, 2, "one initial request plus one post-refresh retry");
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    assert.equal(
      text,
      "Moonshot search failed: Kimi Code authorization is no longer valid. Sign in again with /login kimi-coding.",
    );
    assert.doesNotMatch(text, /still unauthorized/);
  });

  it("returns an error result when OAuth credentials are missing", async () => {
    const tool = buildMoonshotSearchTool({
      deps: {
        fetch: (() => {
          throw new Error("fetch should not be called");
        }) as typeof fetch,
        getAccessToken: async () => null,
      },
    });

    const result = await tool.execute(
      "tool-call-1",
      { query: "kimi code" },
      undefined,
      undefined,
      undefined as never,
    );

    assert.match(
      result.content[0].type === "text" ? result.content[0].text : "",
      /\/login kimi-coding/,
    );
  });

  it("renders collapsed search results by default", () => {
    const tool = buildMoonshotSearchTool();
    const component = tool.renderResult!(
      {
        content: [{ type: "text", text: "full json" }],
        details: [{ title: "Example", url: "https://example.com", snippet: "Summary" }],
      },
      { expanded: false, isPartial: false },
      undefined as never,
      undefined as never,
    );

    assert.equal(renderText(component), "moonshot_search returned 1 result(s); first: Example");
  });

  it("can render search results expanded by default when configured", () => {
    const tool = buildMoonshotSearchTool({ defaultCollapsed: false });
    const component = tool.renderResult!(
      {
        content: [{ type: "text", text: "full json" }],
        details: [{ title: "Example", url: "https://example.com", snippet: "Summary" }],
      },
      { expanded: false, isPartial: false },
      undefined as never,
      undefined as never,
    );

    assert.match(renderText(component), /"url": "https:\/\/example.com"/);
  });
});

describe("moonshot_search: per-call auth via ctx (plan PR 7, WS-G item 1)", () => {
  it("default auth: resolves the provider OAuth bearer via ctx.modelRegistry using the subscription-tool purpose", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls.push({ init: init ?? {} });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const authCalls: string[] = [];
    const tool = buildMoonshotSearchTool({ deps: { fetch: mockFetch } });
    const ctx = fakeCtx(async (providerId) => {
      authCalls.push(providerId);
      return { auth: { headers: { Authorization: "Bearer ctx-bearer" } }, source: "OAuth" };
    });

    await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, ctx);

    assert.deepEqual(authCalls, ["kimi-coding"]);
    assert.equal(
      (calls[0].init.headers as Record<string, string>).Authorization,
      "Bearer ctx-bearer",
    );
  });

  it("default auth: a stored apiKey-only credential is rejected with the actionable OAuth-subscription message, no request sent", async () => {
    const tool = buildMoonshotSearchTool({
      deps: {
        fetch: (() => {
          throw new Error("must not fetch");
        }) as typeof fetch,
      },
    });
    const ctx = fakeCtx(async () => ({ auth: { apiKey: "sk-only" }, source: "API key" }));

    const result = await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, ctx);

    assert.match(
      result.content[0]?.type === "text" ? result.content[0].text : "",
      /OAuth subscription/,
    );
  });

  it('authRef "env:VAR": uses the env token and never consults ctx for it', async () => {
    const original = process.env.MOON_TEST_SEARCH_KEY;
    process.env.MOON_TEST_SEARCH_KEY = "env-token";
    try {
      const calls: Array<{ init: RequestInit }> = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        calls.push({ init: init ?? {} });
        return new Response(JSON.stringify({ search_results: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      let ctxConsulted = false;
      const tool = buildMoonshotSearchTool({
        deps: { fetch: mockFetch },
        service: { authRef: "env:MOON_TEST_SEARCH_KEY" },
      });
      const ctx = fakeCtx(async () => {
        ctxConsulted = true;
        return {
          auth: { headers: { Authorization: "Bearer should-not-be-used" } },
          source: "OAuth",
        };
      });

      await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, ctx);

      assert.equal(
        (calls[0].init.headers as Record<string, string>).Authorization,
        "Bearer env-token",
      );
      assert.equal(
        ctxConsulted,
        false,
        "the provider registry must not be consulted for the token",
      );
    } finally {
      if (original === undefined) delete process.env.MOON_TEST_SEARCH_KEY;
      else process.env.MOON_TEST_SEARCH_KEY = original;
    }
  });

  it('authRef "<name>": resolves via ctx.modelRegistry.getProviderAuth(name) (bearer ?? apiKey)', async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls.push({ init: init ?? {} });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const authCalls: string[] = [];
    const tool = buildMoonshotSearchTool({
      deps: { fetch: mockFetch },
      service: { authRef: "other-provider" },
    });
    const ctx = fakeCtx(async (providerId) => {
      authCalls.push(providerId);
      return { auth: { apiKey: "named-key" }, source: "API key" };
    });

    await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, ctx);

    assert.deepEqual(authCalls, ["other-provider"]);
    assert.equal(
      (calls[0].init.headers as Record<string, string>).Authorization,
      "Bearer named-key",
    );
  });

  it("service.baseUrl overrides the search endpoint; unset falls back to the coding v1 base", async () => {
    const calls: Array<{ url: string }> = [];
    const mockFetch: typeof fetch = async (input) => {
      calls.push({ url: String(input) });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const tool = buildMoonshotSearchTool({
      deps: { fetch: mockFetch, getAccessToken: async () => "oauth-token" },
      service: { baseUrl: "https://svc/" },
    });

    await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, undefined as never);

    assert.equal(calls[0].url, "https://svc/search");
  });

  it("401 on the default (ctx) path forces exactly one refresh + retry", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls.push({ init: init ?? {} });
      if (calls.length === 1) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify({ search_results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const refreshCalls: Array<{ providerId: string; rejected?: string }> = [];
    const tool = buildMoonshotSearchTool({ deps: { fetch: mockFetch } });
    const ctx = fakeCtx(async (providerId, options) => {
      if (options?.forceOAuthRefresh) {
        refreshCalls.push({ providerId, rejected: options.rejectedAccessToken });
        return { auth: { headers: { Authorization: "Bearer fresh-bearer" } }, source: "OAuth" };
      }
      return { auth: { headers: { Authorization: "Bearer stale-bearer" } }, source: "OAuth" };
    });

    await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, ctx);

    assert.equal(calls.length, 2);
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0]?.rejected, "stale-bearer");
    assert.equal(
      (calls[1].init.headers as Record<string, string>).Authorization,
      "Bearer fresh-bearer",
    );
  });

  it("401 on an env authRef override path never force-refreshes the provider token, returns an actionable error", async () => {
    const original = process.env.MOON_TEST_SEARCH_KEY2;
    process.env.MOON_TEST_SEARCH_KEY2 = "env-token";
    try {
      let fetchCalls = 0;
      const mockFetch: typeof fetch = async () => {
        fetchCalls++;
        return new Response("unauthorized", { status: 401 });
      };
      let ctxCalled = false;
      const tool = buildMoonshotSearchTool({
        deps: { fetch: mockFetch },
        service: { authRef: "env:MOON_TEST_SEARCH_KEY2" },
      });
      const ctx = fakeCtx(async () => {
        ctxCalled = true;
        return { auth: {}, source: "unused" };
      });

      const result = await tool.execute("tool-call-3", { query: "q" }, undefined, undefined, ctx);

      assert.equal(fetchCalls, 1, "no retry attempt on the env-override path");
      assert.equal(ctxCalled, false, "an env-override token is never provider-refreshed");
      assert.match(
        result.content[0]?.type === "text" ? result.content[0].text : "",
        /login kimi-coding/,
      );
    } finally {
      if (original === undefined) delete process.env.MOON_TEST_SEARCH_KEY2;
      else process.env.MOON_TEST_SEARCH_KEY2 = original;
    }
  });
});
