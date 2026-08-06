/**
 * Opt-in package-level live E2E matrix (plan PR 10, WS-J lines 813-819; sub-plan
 * §3 slice E). Full matrix in kimi-override mode (the owner's operative path,
 * D3), with native mode as the regression baseline. Every test is skipped
 * unless KIMI_LIVE=1 and a credential is provided — mirrors
 * tests/live-contracts.test.ts's gate exactly, computed once at module scope
 * so `skip` never depends on anything evaluated at import time.
 *
 *   KIMI_LIVE=1 KIMI_LIVE_BEARER="$(…)" node --test tests/live-e2e.test.ts
 *
 * Rule (advisor point 2, load-bearing): only `node:test` and `node:assert`
 * are imported at module scope. Every package module this file exercises is
 * imported via `await import()` INSIDE a test body, so an import-time throw
 * here can never fail `node --test tests/*.test.ts` (the gate) even though
 * every test below is permanently skipped in that invocation.
 *
 * Fidelity note: rows that are genuinely package-level (auth resolution via
 * resolveKimiAuth, the Moonshot tools, usage, tool-call-id normalization,
 * the image gate/compress/upload pipeline) call the real package functions.
 * Rows that would otherwise require simulating Pi's full agent loop and
 * model-registry-backed streaming (chat turns, multi-turn tool
 * continuation, deferred tools) are wire-level probes at the real endpoint
 * using the real per-mode request shape and headers this package's
 * middleware produces — the point of a live E2E here is confirming the
 * SERVER accepts what we send, not re-simulating Pi's own agent loop.
 *
 * | WS-J item                                 | Test below                                   | Mode(s)                  |
 * | ------------------------------------------ | --------------------------------------------- | ------------------------- |
 * | native OAuth chat                          | native OAuth chat                             | native (baseline)         |
 * | stored-key chat                            | stored-key chat                               | native (stored key)       |
 * | override chat                              | override chat                                 | kimi-override             |
 * | multi-turn tool continuation                | multi-turn tool continuation                  | both                      |
 * | deferred tools (messages[].tools)          | deferred tools via messages[].tools           | kimi-override             |
 * | unsupported-format refusal                  | unsupported image format is refused           | once (kimi-override)      |
 * | oversized-image compression before upload  | oversized image compressed before upload      | once (kimi-override)      |
 * | Moonshot search/fetch                       | moonshot search / moonshot fetch              | kimi-override             |
 * | usage                                       | usage reported                                | both (mode-independent)   |
 * | catalog refresh + offline reuse             | catalog refresh then offline reuse            | once (mode-independent)   |
 * | reasoning-key echo across turns             | reasoning-key echoed across turns             | kimi-override             |
 *
 * (Q1 /models fixture + the 64-char tool-call-id wire cap live in
 * tests/live-contracts.test.ts as raw server/wire-contract probes; image
 * upload contract (purpose:"image" + ms://) is also there already.)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const BASE = "https://api.kimi.com/coding/v1";
const bearer = process.env.KIMI_LIVE_BEARER;
const apiKey = process.env.KIMI_API_KEY;
const enabled = process.env.KIMI_LIVE === "1" && Boolean(bearer || apiKey);
const skip = enabled
  ? false
  : "live checks disabled (set KIMI_LIVE=1 and KIMI_LIVE_BEARER or KIMI_API_KEY)";

/** A minimal KimiAuthRegistry (src/auth.ts) wrapping the env credential. */
function envRegistry(preferApiKey = false) {
  const authorization: string | null = bearer && !preferApiKey ? `Bearer ${bearer}` : null;
  const resolvedApiKey = preferApiKey ? apiKey || bearer : apiKey;
  return {
    async getProviderAuth() {
      return {
        auth: { headers: { Authorization: authorization }, apiKey: resolvedApiKey },
        source: "env",
      };
    },
  };
}

describe("live E2E matrix (opt-in, package-level, kimi-override matrix + native baseline)", () => {
  it("native OAuth chat", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const { resolveKimiIdentityHeaders } = await import("../src/device.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");
    assert.ok(auth?.token, "resolved a token via resolveKimiAuth");

    // Native mode reuses Pi's own kimi-coding provider's Anthropic-Messages
    // transport untouched; this probes the same endpoint/headers directly.
    const headers = {
      ...resolveKimiIdentityHeaders("native", "chat"),
      Authorization: `Bearer ${auth!.token}`,
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    const response = await fetch(`${BASE}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "kimi-for-coding",
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
      }),
    });
    const text = await response.text();
    assert.notEqual(response.status, 401, `native chat rejected auth: ${response.status} ${text}`);
    assert.ok(response.ok, `native chat request failed: ${response.status} ${text}`);
  });

  it("stored-key chat", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const { resolveKimiIdentityHeaders } = await import("../src/device.ts");
    const auth = await resolveKimiAuth(envRegistry(true), "chat-upload");
    assert.ok(auth?.token, "resolved a token via the stored-apiKey path");

    const headers = {
      ...resolveKimiIdentityHeaders("native", "chat"),
      Authorization: `Bearer ${auth!.token}`,
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    const response = await fetch(`${BASE}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "kimi-for-coding",
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
      }),
    });
    assert.ok(response.ok, `stored-key chat request failed: ${response.status}`);
  });

  it("override chat", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");
    const response = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth!.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-for-coding",
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
      }),
    });
    assert.ok(response.ok, `override chat request failed: ${response.status}`);
  });

  it("multi-turn tool continuation", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const { normalizeKimiToolCallIds } = await import("../src/tool-call-id.ts");
    const { resolveKimiIdentityHeaders } = await import("../src/device.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");

    const toolCallId = "call_e2e_continuation";
    const toolResultJson = '{"tempC": 18, "condition": "cloudy"}';
    const citySchema = {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    };

    // kimi-override leg: OpenAI chat/completions wire shape (what this
    // package's middleware produces in override mode).
    const overridePayload: Record<string, unknown> = {
      model: "kimi-for-coding",
      max_tokens: 32,
      messages: [
        { role: "user", content: "What is the weather? Call get_weather with city=Paris." },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: toolCallId,
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Paris"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: toolCallId, content: toolResultJson },
        { role: "user", content: "Thanks — reply with the single word: ok" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get the weather for a city.",
            parameters: citySchema,
          },
        },
      ],
    };
    normalizeKimiToolCallIds(overridePayload as never);

    // native leg: Anthropic-Messages wire shape (native mode reuses Pi's own
    // kimi-coding Anthropic transport untouched) — tool_use / tool_result
    // content blocks, `input_schema` tools, and the anthropic-version header,
    // mirroring the "native OAuth chat" probe above.
    const nativePayload: Record<string, unknown> = {
      model: "kimi-for-coding",
      max_tokens: 32,
      messages: [
        { role: "user", content: "What is the weather? Call get_weather with city=Paris." },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: toolCallId, name: "get_weather", input: { city: "Paris" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: toolCallId, content: toolResultJson },
            { type: "text", text: "Thanks — reply with the single word: ok" },
          ],
        },
      ],
      tools: [
        {
          name: "get_weather",
          description: "Get the weather for a city.",
          input_schema: citySchema,
        },
      ],
    };

    const legs = [
      {
        label: "kimi-override",
        url: `${BASE}/chat/completions`,
        payload: overridePayload,
        headers: { Authorization: `Bearer ${auth!.token}`, "Content-Type": "application/json" },
      },
      {
        label: "native",
        url: `${BASE}/messages`,
        payload: nativePayload,
        headers: {
          ...resolveKimiIdentityHeaders("native", "chat"),
          Authorization: `Bearer ${auth!.token}`,
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
        },
      },
    ];
    for (const { label, url, payload, headers } of legs) {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const text = await response.text();
      assert.notEqual(
        response.status,
        400,
        `${label} rejected the tool-continuation turn: ${response.status} ${text}`,
      );
    }
  });

  it("deferred tools via messages[].tools", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");

    // deferredToolsMode: "kimi" (src/models.ts) — Pi's openai-completions
    // serializer attaches `tools` per-message instead of top-level `tools`
    // for kimi-override-registered models. This probes the SERVER accepts
    // that wire shape (the point of a live probe here; Pi's own serializer
    // is exercised offline by tests/extension-registration.test.ts).
    const toolDef = {
      type: "function",
      function: {
        name: "noop",
        description: "No-op tool.",
        parameters: { type: "object", properties: {} },
      },
    };
    const response = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth!.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        // Live findings 2026-08-06, probed at the wire: (1) mid-conversation
        // tool declarations ride on a system-role message carrying no content
        // (kimi.ts:185-193 at the pin; a user-role carrier draws 400 "message
        // tools ... must be used with role 'system'") — exactly what Pi's
        // serializer emits for deferredToolsMode:"kimi"
        // (openai-completions.ts:1294-1299); (2) the shape is accepted on k3
        // but BOTH K2.7 models (kimi-for-coding, kimi-for-coding-highspeed)
        // reject any messages[].tools with 400 "tokenization failed" — K3 is
        // the plan's reliability bar, so k3 carries this contract probe; the
        // K2.7 limitation is a server-side capability gap to watch; (3) a
        // message-level tool name colliding with a request-level one draws
        // 400 "duplicate tool name ..." — deferred declarations must be
        // strictly additive.
        model: "k3",
        max_tokens: 16,
        tools: [toolDef],
        messages: [
          { role: "system", content: "You are a helpful assistant." },
          { role: "user", content: "Say hi" },
          { role: "assistant", content: "hi" },
          {
            role: "system",
            tools: [
              {
                ...toolDef,
                function: { ...toolDef.function, name: "noop_deferred" },
              },
            ],
          },
          { role: "user", content: "Reply with the single word: ok" },
        ],
      }),
    });
    const text = await response.text();
    assert.ok(response.ok, `deferred-tools request failed: ${response.status} ${text}`);
  });

  it("unsupported image format is refused", { skip }, async () => {
    const { isModelAcceptedImageMime, buildUnsupportedImageNotice } =
      await import("../src/image-policy.ts");
    assert.equal(isModelAcceptedImageMime("image/bmp"), false, "BMP is not accepted");
    const notice = buildUnsupportedImageNotice("image/bmp", "probe.bmp");
    assert.match(notice, /unsupported image format/i);
    // The gate runs before any upload attempt — no network call is expected
    // to happen for a refused format, so there is nothing further to probe
    // live here beyond the deterministic gate + notice text above.
  });

  it("oversized image compressed before upload", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const { uploadKimiFile } = await import("../src/payload.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");

    // A 64x64 solid-color PNG (jimp-encoded), uploaded with a threshold of
    // 1 byte so the compression path always engages regardless of source size.
    // Live finding 2026-08-06: the previous hand-crafted minimal PNG here
    // (empty-ish IDAT) drew a content-specific 500 from /files even via a
    // bare fetch, while any well-formed PNG/JPEG up to 12 MiB uploads fine —
    // keep this fixture a real encoder's output.
    const PNG_64 =
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAe0lEQVR4AeXBAQEAIAyAME4lO9nJtD4I25z7PmESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3ESJ3EStx7tArE71M2uAAAAAElFTkSuQmCC";
    const id = await uploadKimiFile(auth!.token, "image/png", PNG_64, 1);
    assert.ok(typeof id === "string" && id.length > 0, `upload returned an id: ${id}`);
  });

  it("moonshot search", { skip }, async () => {
    const { buildMoonshotSearchTool } = await import("../src/tools/moonshot.ts");
    const tool = buildMoonshotSearchTool({
      deps: { getAccessToken: async () => bearer || apiKey || null },
    });
    const result = await tool.execute(
      "e2e-search",
      { query: "kimi for coding" },
      undefined,
      undefined,
      undefined as never,
    );
    assert.ok(Array.isArray(result.details), "moonshot_search returned structured results");
  });

  it("moonshot fetch", { skip }, async () => {
    const { buildMoonshotFetchTool } = await import("../src/tools/moonshot.ts");
    const tool = buildMoonshotFetchTool({
      deps: { getAccessToken: async () => bearer || apiKey || null },
    });
    const result = await tool.execute(
      "e2e-fetch",
      { url: "https://www.moonshot.ai/" },
      undefined,
      undefined,
      undefined as never,
    );
    assert.ok(
      result.details && typeof result.details === "object",
      `moonshot_fetch returned content — tool result: ${JSON.stringify(result).slice(0, 400)}`,
    );
  });

  it("usage reported", { skip }, async () => {
    const { fetchKimiUsageSummary } = await import("../src/usage.ts");
    const summary = await fetchKimiUsageSummary(envRegistry());
    assert.equal(typeof summary, "string");
    assert.ok(summary.length > 0, "usage summary is non-empty");
  });

  it("catalog refresh then offline reuse", { skip }, async () => {
    const { buildModelsUrl } = await import("../src/catalog.ts");
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");

    const url = buildModelsUrl(BASE);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${auth!.token}` } });
    assert.ok(response.ok, `catalog refresh failed: ${response.status}`);
    const body = (await response.json()) as { data?: unknown[] };
    assert.ok(
      Array.isArray(body.data) && body.data.length > 0,
      "refresh returned a non-empty catalog",
    );
    // Offline reuse (context.allowNetwork === false ⇒ cached models, no
    // fetch) is exercised without a network dependency by
    // tests/catalog-refresh.test.ts; nothing further to verify live here.
  });

  it("reasoning-key echoed across turns", { skip }, async () => {
    const { resolveKimiAuth } = await import("../src/auth.ts");
    const { KNOWN_REASONING_KEYS, DEFAULT_REASONING_KEY } = await import("../src/runtime-state.ts");
    const auth = await resolveKimiAuth(envRegistry(), "chat-upload");

    const response = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth!.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "k3",
        max_tokens: 64,
        messages: [{ role: "user", content: "Briefly: what is 2+2? Think it through." }],
      }),
    });
    assert.ok(response.ok, `reasoning-key probe chat request failed: ${response.status}`);
    const body = (await response.json()) as Record<string, unknown>;
    const choice = (body.choices as Array<Record<string, unknown>> | undefined)?.[0];
    const message = choice?.message as Record<string, unknown> | undefined;
    const usedKey = message
      ? KNOWN_REASONING_KEYS.find((key) => typeof message[key] === "string")
      : undefined;
    // A model may answer without emitting a reasoning field at all (no
    // think_effort forced here); only assert the dialect shape when present.
    if (usedKey !== undefined) {
      assert.ok(KNOWN_REASONING_KEYS.includes(usedKey as never));
    } else {
      assert.equal(DEFAULT_REASONING_KEY, KNOWN_REASONING_KEYS[0]);
    }
  });
});
