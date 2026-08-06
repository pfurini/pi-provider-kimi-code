import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { KIMI_LOGIN_REQUIRED_MESSAGE } from "../src/auth.ts";
import { DEFAULT_KIMI_CODE_CONFIG, type KimiResolvedModelConfig } from "../src/config.ts";
import {
  applyKimiPayloadMutations,
  type JsonRecord,
  type KimiPayloadContext,
  resolveCacheRetention,
  resolveReasoningForLevel,
  uploadKimiFile,
} from "../src/payload.ts";
import {
  createKimiStreamSimple,
  filterEmptyResponseStream,
  mergeKimiRequestHeaders,
  resolveKimiApiKey,
} from "../src/stream.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";
import { makeImage, toDataUrl } from "./image-fixtures.ts";

const defaultModelConfig: KimiResolvedModelConfig = { ...DEFAULT_KIMI_CODE_CONFIG.model };

// WS-F: the upload cache is now caller-owned. Share one Map across baseCtx()
// calls in a test (reset per test) so the former module-global caching-across-
// turns behavior still holds.
const sharedUploadCache = new Map<string, string>();

// Real 2x2 images: the image gate (C4b) refuses inputs whose magic bytes are not
// a recognized accepted format, so upload tests must use genuine image bytes.
// These are well under the compression budget/edge, so they pass through
// uncompressed and the uploader receives the original base64 unchanged.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWM0TjvznwEImBigAAAj3wJoZVlOTgAAAABJRU5ErkJggg==";
const JPEG_B64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9PjsBCgsLDg0OHBAQHDsoIig7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O//AABEIAAIAAgMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AMevsDxD/9k=";

const baseCtx = (overrides: Partial<KimiPayloadContext> = {}): KimiPayloadContext => ({
  api: "anthropic-messages",
  uploadCacheScope: "test-account",
  uploadCache: sharedUploadCache,
  cacheRetention: "short",
  modelConfig: defaultModelConfig,
  ...overrides,
});

describe("applyKimiPayloadMutations", () => {
  beforeEach(() => {
    sharedUploadCache.clear();
  });

  it('rewrites role: "developer" to "system" so Kimi accepts the message', async () => {
    const payload: JsonRecord = {
      messages: [
        { role: "developer", content: "rules" },
        { role: "user", content: "hi" },
      ],
    };
    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));
    const messages = payload.messages as JsonRecord[];
    assert.equal(messages[0]?.role, "system");
    assert.equal(messages[1]?.role, "user");
  });

  it("injects prompt_cache_key from cacheKey when cacheRetention is not 'none'", async () => {
    const payload: JsonRecord = { messages: [{ role: "user", content: "hi" }] };
    await applyKimiPayloadMutations(
      payload,
      baseCtx({ cacheKey: "sess-1", cacheRetention: "short" }),
    );
    assert.equal(payload.prompt_cache_key, "sess-1");
  });

  it("does not inject prompt_cache_key when cacheRetention is 'none'", async () => {
    const payload: JsonRecord = { messages: [{ role: "user", content: "hi" }] };
    await applyKimiPayloadMutations(
      payload,
      baseCtx({ cacheKey: "sess-1", cacheRetention: "none" }),
    );
    assert.equal(payload.prompt_cache_key, undefined);
  });

  it("honors PI_CACHE_RETENTION=none when no option override is provided", () => {
    const old = process.env.PI_CACHE_RETENTION;
    try {
      process.env.PI_CACHE_RETENTION = "none";
      assert.equal(resolveCacheRetention(undefined), "none");
    } finally {
      if (old === undefined) delete process.env.PI_CACHE_RETENTION;
      else process.env.PI_CACHE_RETENTION = old;
    }
  });

  it("respects an existing payload.prompt_cache_key (caller has final say)", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      prompt_cache_key: "explicit-key",
    };
    await applyKimiPayloadMutations(
      payload,
      baseCtx({ cacheKey: "sess-1", cacheRetention: "short" }),
    );
    assert.equal(payload.prompt_cache_key, "explicit-key");
  });

  it("uploads inline base64 images in openai payloads and replaces the URL with the uploader's id", async () => {
    const calls: Array<{ mimeType: string; data: string }> = [];
    const upload = async (mimeType: string, data: string) => {
      calls.push({ mimeType, data });
      return "ms://abc123";
    };

    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${PNG_B64}` },
            },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions", upload }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.mimeType, "image/png");
    assert.equal(calls[0]?.data, PNG_B64);
    const messages = payload.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const block = content[0] as JsonRecord;
    const imageUrl = block.image_url as JsonRecord;
    assert.equal(imageUrl.url, "ms://abc123");
  });

  it("is idempotent on an already-compressed inline image (pass-2 backstop safety)", async () => {
    // The fail-closed overlay's pass-2 now re-runs the full pipeline as a backstop
    // for downstream-injected images. Its safety rests on a second application
    // being byte-stable: pass-1 output has edge <= max_edge_px and bytes <=
    // byteBudget, so pass-2 hits the compressor's pre-decode passthrough and the
    // gate's canonical no-op. Verify that directly rather than by inspection.
    const bigPng = await makeImage(2400, 8, "image/png");
    const dataUrl = toDataUrl("image/png", bigPng);
    const payload: JsonRecord = {
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] }],
    };
    // Below the inline threshold -> the compressed bytes stay inline (no upload).
    const upload = async () => null;
    const ctx = baseCtx({ api: "openai-completions", upload });

    await applyKimiPayloadMutations(payload, ctx);
    const afterFirst = structuredClone(payload);
    await applyKimiPayloadMutations(payload, ctx);
    assert.deepEqual(payload, afterFirst, "a second full pass must be byte-stable");
  });

  it("uploads inline base64 videos in openai payloads and replaces the URL with the uploader's id", async () => {
    const calls: Array<{ mimeType: string; data: string }> = [];
    const upload = async (mimeType: string, data: string) => {
      calls.push({ mimeType, data });
      return "ms://video-id";
    };

    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "video_url",
              video_url: { url: "data:video/mp4;base64,AAAA" },
            },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions", upload }));

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.mimeType, "video/mp4");
    assert.equal(calls[0]?.data, "AAAA");
    const messages = payload.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const block = content[0] as JsonRecord;
    const videoUrl = block.video_url as JsonRecord;
    assert.equal(videoUrl.url, "ms://video-id");
  });

  it("leaves non-data video_url values untouched", async () => {
    let invocations = 0;
    const upload = async () => {
      invocations++;
      return "ms://never";
    };

    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [
            { type: "video_url", video_url: { url: "ms://already-uploaded" } },
            { type: "video_url", video_url: { url: "https://example.com/clip.mp4" } },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions", upload }));

    assert.equal(invocations, 0);
    const messages = payload.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const block = content[0] as JsonRecord;
    const videoUrl = block.video_url as JsonRecord;
    assert.equal(videoUrl.url, "ms://already-uploaded");
    const httpBlock = content[1] as JsonRecord;
    assert.equal((httpBlock.video_url as JsonRecord).url, "https://example.com/clip.mp4");
  });

  it("drops empty assistant content when OpenAI tool calls are present", async () => {
    const payload: JsonRecord = {
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "  " }],
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "x", arguments: "{}" } },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));

    const messages = payload.messages as JsonRecord[];
    assert.equal(messages[0]?.content, undefined);
  });

  it("drops null assistant content when OpenAI tool calls are present (pi-ai shape; oracle-verified)", async () => {
    // pi-ai's openai-completions serializer emits `content: null` (not an empty
    // string/array) for an assistant tool-call message with no text. Upstream's
    // kimi trait deletes the key; the overlay must match (WS-E I8 caught this).
    const payload: JsonRecord = {
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "x", arguments: "{}" } },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));

    const messages = payload.messages as JsonRecord[];
    assert.equal("content" in messages[0]!, false, "null content key is deleted, not left as null");
  });

  it("fills missing OpenAI tool parameter schema types", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "search",
            parameters: {
              type: "object",
              properties: {
                mode: { enum: ["smart", "full"] },
                limit: { minimum: 1 },
                filters: {
                  properties: {
                    tag: { const: "code" },
                  },
                },
                choice: {
                  anyOf: [{ enum: ["a"] }, { enum: ["b"] }],
                },
              },
            },
          },
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));

    const tools = payload.tools as JsonRecord[];
    const tool = tools[0] as JsonRecord;
    const fn = tool.function as JsonRecord;
    const parameters = fn.parameters as JsonRecord;
    const properties = parameters.properties as Record<string, JsonRecord>;
    assert.equal(properties.mode.type, "string");
    assert.equal(properties.limit.type, "number");
    assert.equal(properties.filters.type, "object");
    const filtersProperties = properties.filters.properties as Record<string, JsonRecord>;
    assert.equal(filtersProperties.tag.type, "string");
    assert.equal(properties.choice.type, undefined);
  });

  it("converts $-prefixed tools to builtin_function and drops their params (openai)", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: { name: "$web_search", parameters: { type: "object", properties: {} } },
        },
        {
          type: "function",
          function: { name: "read", parameters: { type: "object", properties: { p: {} } } },
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));

    const tools = payload.tools as JsonRecord[];
    assert.deepEqual(tools[0], { type: "builtin_function", function: { name: "$web_search" } });
    // The non-$ tool is still schema-normalized (missing type back-filled).
    const readFn = tools[1].function as JsonRecord;
    const props = (readFn.parameters as JsonRecord).properties as Record<string, JsonRecord>;
    assert.equal(props.p.type, "string");
  });

  it("normalizes mid-conversation message.tools the same way (openai)", async () => {
    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: "hi",
          tools: [
            { type: "function", function: { name: "$rag", parameters: { type: "object" } } },
            { type: "function", function: { name: "grep", parameters: { properties: { q: {} } } } },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));

    const msgTools = (payload.messages as JsonRecord[])[0].tools as JsonRecord[];
    assert.deepEqual(msgTools[0], { type: "builtin_function", function: { name: "$rag" } });
    // The non-$ tool is schema-normalized (missing property type back-filled).
    const grepParams = (msgTools[1].function as JsonRecord).parameters as JsonRecord;
    const grepProps = grepParams.properties as Record<string, JsonRecord>;
    assert.equal(grepProps.q.type, "string");
  });

  it("is idempotent for $-builtin conversion", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: { name: "$web_search", parameters: { type: "object" } },
        },
      ],
    };
    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));
    const once = structuredClone(payload);
    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));
    assert.deepEqual(payload, once);
  });

  it("does not convert $-named tools on the native anthropic path", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "$literal", input_schema: { type: "object" } }],
    };
    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages" }));
    const tools = payload.tools as JsonRecord[];
    assert.equal(tools[0].type, undefined);
    assert.equal(tools[0].name, "$literal");
  });

  it("uploads inline base64 images in anthropic payloads and rewrites source type to 'url'", async () => {
    const upload = async () => "ms://anthropic-id";
    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: JPEG_B64 },
            },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages", upload }));
    const messages = payload.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const block = content[0] as JsonRecord;
    const source = block.source as JsonRecord;
    assert.equal(source.type, "url");
    assert.equal(source.url, "ms://anthropic-id");
  });

  it("reuses uploaded ms:// results across requests without re-uploading", async () => {
    let invocations = 0;
    const upload = async () => {
      invocations++;
      return "ms://persisted";
    };
    const makePayload = (): JsonRecord => ({
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } }],
        },
      ],
    });

    await applyKimiPayloadMutations(makePayload(), baseCtx({ api: "openai-completions", upload }));
    const second = makePayload();
    await applyKimiPayloadMutations(second, baseCtx({ api: "openai-completions", upload }));

    assert.equal(invocations, 1);
    const messages = second.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const imageUrl = (content[0] as JsonRecord).image_url as JsonRecord;
    assert.equal(imageUrl.url, "ms://persisted");
  });

  it("reuses uploads across requests for anthropic payloads too", async () => {
    let invocations = 0;
    const upload = async () => {
      invocations++;
      return "ms://anthropic-persisted";
    };
    const makePayload = (): JsonRecord => ({
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG_B64 } },
          ],
        },
      ],
    });

    await applyKimiPayloadMutations(makePayload(), baseCtx({ api: "anthropic-messages", upload }));
    const second = makePayload();
    await applyKimiPayloadMutations(second, baseCtx({ api: "anthropic-messages", upload }));

    assert.equal(invocations, 1);
    const messages = second.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const source = (content[0] as JsonRecord).source as JsonRecord;
    assert.equal(source.type, "url");
    assert.equal(source.url, "ms://anthropic-persisted");
  });

  it("does not reuse uploads across cache scopes", async () => {
    let invocations = 0;
    const upload = async () => `ms://account-${++invocations}`;
    const makePayload = (): JsonRecord => ({
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } }],
        },
      ],
    });

    await applyKimiPayloadMutations(
      makePayload(),
      baseCtx({ api: "openai-completions", upload, uploadCacheScope: "account-a" }),
    );
    const second = makePayload();
    await applyKimiPayloadMutations(
      second,
      baseCtx({ api: "openai-completions", upload, uploadCacheScope: "account-b" }),
    );

    assert.equal(invocations, 2);
    const messages = second.messages as JsonRecord[];
    const content = messages[0]?.content as JsonRecord[];
    const imageUrl = (content[0] as JsonRecord).image_url as JsonRecord;
    assert.equal(imageUrl.url, "ms://account-2");
  });

  it("caches uploads so the same image is uploaded only once per request", async () => {
    let invocations = 0;
    const upload = async () => {
      invocations++;
      return "ms://cached";
    };
    const payload: JsonRecord = {
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } },
            { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } },
          ],
        },
      ],
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions", upload }));
    assert.equal(invocations, 1);
  });

  it("leaves unrelated payload fields untouched", async () => {
    const payload: JsonRecord = {
      model: "kimi-for-coding",
      messages: [{ role: "user", content: "hi" }],
      seed: 42,
    };
    await applyKimiPayloadMutations(payload, baseCtx());
    assert.equal(payload.model, "kimi-for-coding");
    assert.equal(payload.seed, 42);
  });

  it("omits temperature and top_p when not explicitly configured (official default)", async () => {
    // The official kimi-code client sends neither unless KIMI_MODEL_TEMPERATURE /
    // KIMI_MODEL_TOP_P are set; any value pi-ai seeded must be dropped, including
    // the previously pinned 1.0 / 0.95.
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.4,
      top_p: 0.8,
    };
    await applyKimiPayloadMutations(payload, baseCtx());
    assert.equal(payload.temperature, undefined);
    assert.equal(payload.top_p, undefined);

    const pinned: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      temperature: 1,
      top_p: 0.95,
    };
    await applyKimiPayloadMutations(pinned, baseCtx());
    assert.equal(pinned.temperature, undefined);
    assert.equal(pinned.top_p, undefined);
  });

  it("sends temperature and top_p only when explicitly configured", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };
    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        modelConfig: { ...defaultModelConfig, generation: { temperature: 0.7, topP: 0.9 } },
      }),
    );
    assert.equal(payload.temperature, 0.7);
    assert.equal(payload.top_p, 0.9);
  });

  it("clamps tool_choice to auto for K2.7 Code", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      tool_choice: "required",
    };
    await applyKimiPayloadMutations(payload, baseCtx());
    assert.equal(payload.tool_choice, "auto");
  });

  it("omits effort when the model does not advertise supported efforts", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      extra_body: { thinking: { keep: "all" } },
    };

    await applyKimiPayloadMutations(payload, baseCtx({ reasoning: "high" }));

    assert.equal(payload.reasoning_effort, undefined);
    assert.equal(payload.extra_body, undefined);
    assert.deepEqual(payload.thinking, { keep: "all", type: "enabled" });
  });

  it("sends effort inside thinking when the model advertises it", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, supportEfforts: ["low", "high"] },
      }),
    );

    assert.equal(payload.reasoning_effort, undefined);
    assert.deepEqual(payload.thinking, { type: "enabled", effort: "high", keep: "all" });
  });

  it("sends K3 max effort for Pi max and xhigh levels", async () => {
    for (const reasoning of ["max", "xhigh"] as ThinkingLevel[]) {
      const payload: JsonRecord = { messages: [{ role: "user", content: "hi" }] };
      await applyKimiPayloadMutations(
        payload,
        baseCtx({
          reasoning,
          modelConfig: {
            ...defaultModelConfig,
            supportEfforts: ["max"],
            defaultEffort: "max",
          },
        }),
      );
      assert.deepEqual(payload.thinking, { type: "enabled", effort: "max", keep: "all" });
    }
  });

  it("keeps pi-ai's adaptive thinking shape and maps effort into output_config", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive", display: "summarized" },
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, supportEfforts: ["low", "high"] },
      }),
    );

    assert.deepEqual(payload.thinking, { type: "adaptive", display: "summarized" });
    assert.deepEqual(payload.output_config, { effort: "high" });
  });

  it("disables adaptive thinking when the level maps to off", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "minimal",
        modelConfig: {
          ...defaultModelConfig,
          reasoningMap: {
            ...defaultModelConfig.reasoningMap,
            minimal: { effort: null, enabled: false },
          },
          supportEfforts: ["low", "high"],
        },
      }),
    );

    assert.deepEqual(payload.thinking, { type: "disabled" });
    assert.equal(payload.output_config, undefined);
  });

  it("drops adaptive output_config when the mapped effort is not advertised", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "stale" },
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, supportEfforts: ["low"] },
      }),
    );

    assert.deepEqual(payload.thinking, { type: "adaptive", display: "summarized" });
    assert.equal(payload.output_config, undefined);
  });

  it("applies thinkingKeep only when reasoning is enabled", async () => {
    const enabledPayload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };
    await applyKimiPayloadMutations(
      enabledPayload,
      baseCtx({ reasoning: "high", modelConfig: { ...defaultModelConfig, thinkingKeep: "all" } }),
    );
    assert.deepEqual(enabledPayload.thinking, { type: "enabled", keep: "all" });

    const disabledPayload: JsonRecord = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "read", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "ok" },
      ],
      extra_body: { thinking: { keep: "all" } },
    };
    await applyKimiPayloadMutations(
      disabledPayload,
      baseCtx({
        reasoning: "none" as ThinkingLevel,
        modelConfig: { ...defaultModelConfig, thinkingKeep: "all" },
      }),
    );
    assert.deepEqual(disabledPayload.thinking, { type: "disabled" });
    assert.equal(disabledPayload.reasoning_effort, undefined);
    assert.equal((disabledPayload.messages as JsonRecord[])[0]?.reasoning_content, undefined);
  });

  it("replays empty reasoning for preserved-thinking assistant history", async () => {
    const payload: JsonRecord = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "read", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "ok" },
      ],
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        api: "openai-completions",
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, thinkingKeep: "all" },
      }),
    );

    const messages = payload.messages as JsonRecord[];
    assert.equal(messages[0]?.reasoning_content, "");
  });

  it("echoes the ctx reasoning key when back-filling preserved-thinking history (R2)", async () => {
    const payload: JsonRecord = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "read", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "ok" },
      ],
    };

    const ctx = baseCtx({
      api: "openai-completions",
      reasoning: "high",
      reasoningKey: "reasoning",
      modelConfig: { ...defaultModelConfig, thinkingKeep: "all" },
    });
    await applyKimiPayloadMutations(payload, ctx);

    const messages = payload.messages as JsonRecord[];
    // The dialect key is echoed; the default literal is never written.
    assert.equal(messages[0]?.reasoning, "");
    assert.equal(messages[0]?.reasoning_content, undefined);

    // Idempotent: the overlay's fail-closed second pass is a no-op.
    await applyKimiPayloadMutations(payload, ctx);
    assert.equal((payload.messages as JsonRecord[])[0]?.reasoning, "");
    assert.equal((payload.messages as JsonRecord[])[0]?.reasoning_content, undefined);
  });

  it("renames deprecated max_tokens to max_completion_tokens on OpenAI path", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 128,
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));

    assert.equal(payload.max_tokens, undefined);
    assert.equal(payload.max_completion_tokens, 128);
  });

  it("preserves max_tokens on Anthropic path", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 128,
    };

    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages" }));

    assert.equal(payload.max_tokens, 128);
    assert.equal(payload.max_completion_tokens, undefined);
  });

  it("caps Anthropic max_tokens without adding OpenAI fields", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 64000,
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        api: "anthropic-messages",
        modelConfig: { ...defaultModelConfig, generation: { maxCompletionTokens: 32000 } },
      }),
    );

    assert.equal(payload.max_tokens, 32000);
    assert.equal(payload.max_completion_tokens, undefined);
  });

  it("preserves a lower Anthropic output cap supplied through extra_body", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      extra_body: { max_tokens: 128 },
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        api: "anthropic-messages",
        modelConfig: { ...defaultModelConfig, generation: { maxCompletionTokens: 32000 } },
      }),
    );

    assert.equal(payload.extra_body, undefined);
    assert.equal(payload.max_tokens, 128);
    assert.equal(payload.max_completion_tokens, undefined);
  });

  it("keeps the lower request-time output cap when config sets a larger maximum", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 128,
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        api: "openai-completions",
        modelConfig: { ...defaultModelConfig, generation: { maxCompletionTokens: 32000 } },
      }),
    );

    assert.equal(payload.max_tokens, undefined);
    assert.equal(payload.max_completion_tokens, 128);

    const largerPayload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 64000,
    };
    await applyKimiPayloadMutations(
      largerPayload,
      baseCtx({
        api: "openai-completions",
        modelConfig: { ...defaultModelConfig, generation: { maxCompletionTokens: 32000 } },
      }),
    );
    assert.equal(largerPayload.max_completion_tokens, 32000);
  });

  it("suppresses reasoning fields when supportsThinkingType is 'no'", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
      thinking: { type: "enabled", effort: "high" },
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, supportsThinkingType: "no" },
      }),
    );

    assert.equal(payload.reasoning_effort, undefined);
    assert.equal(payload.thinking, undefined);
  });

  it("forces thinking enabled when supportsThinkingType is 'only' and caller asks for off", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "none" as ThinkingLevel,
        modelConfig: { ...defaultModelConfig, supportsThinkingType: "only" },
      }),
    );

    assert.equal(payload.reasoning_effort, undefined);
    assert.deepEqual(payload.thinking, { type: "enabled", keep: "all" });
  });

  it("preserves caller reasoning when supportsThinkingType is 'only' and caller already enabled", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, supportsThinkingType: "only" },
      }),
    );

    assert.equal(payload.reasoning_effort, undefined);
    assert.deepEqual(payload.thinking, { type: "enabled", keep: "all" });
  });

  it("forces thinking enabled when supportsThinkingType is 'only' and reasoning is missing", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        modelConfig: {
          ...defaultModelConfig,
          supportsThinkingType: "only",
          supportEfforts: ["medium", "high"],
          defaultEffort: "high",
        },
      }),
    );

    assert.equal(payload.reasoning_effort, undefined);
    assert.deepEqual(payload.thinking, { type: "enabled", effort: "high", keep: "all" });
  });

  it("behaves normally when supportsThinkingType is 'both'", async () => {
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
    };

    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        reasoning: "high",
        modelConfig: { ...defaultModelConfig, supportsThinkingType: "both" },
      }),
    );

    assert.equal(payload.reasoning_effort, undefined);
    assert.deepEqual(payload.thinking, { type: "enabled", keep: "all" });
  });
});

describe("uploadKimiFile", () => {
  const PNG_BASE64 = "aGVsbG8=";
  const fileResponse = (id: string) => new Response(JSON.stringify({ id }), { status: 200 });
  const unauthorizedResponse = () =>
    new Response(
      JSON.stringify({ error: { message: "invalid", type: "invalid_authentication_error" } }),
      {
        status: 401,
      },
    );

  it("retries with a refreshed token when the files endpoint returns 401", async () => {
    const authHeaders: Array<string | undefined> = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      authHeaders.push(headers?.Authorization);
      return authHeaders.length === 1 ? unauthorizedResponse() : fileResponse("file-1");
    };
    const refreshCalls: string[] = [];
    const refreshAccessToken = async (token: string) => {
      refreshCalls.push(token);
      return "new-token";
    };

    const result = await uploadKimiFile("old-token", "image/png", PNG_BASE64, 0, {
      fetch: fakeFetch,
      refreshAccessToken,
    });

    assert.equal(result, "ms://file-1");
    assert.deepEqual(refreshCalls, ["old-token"]);
    assert.deepEqual(authHeaders, ["Bearer old-token", "Bearer new-token"]);
  });

  it("drains the unauthorized response before retrying", async () => {
    const staleResponse = unauthorizedResponse();
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls++;
      return fetchCalls === 1 ? staleResponse : fileResponse("file-1");
    };

    const result = await uploadKimiFile("old-token", "image/png", PNG_BASE64, 0, {
      fetch: fakeFetch,
      refreshAccessToken: async () => "new-token",
    });

    assert.equal(result, "ms://file-1");
    assert.equal(staleResponse.bodyUsed, true);
  });

  it("throws (surfacing the provider error) without retrying when refresh yields no new token", async () => {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls++;
      return unauthorizedResponse();
    };

    // An above-threshold image (threshold 0) that cannot be uploaded surfaces the
    // provider error unmodified — null is reserved for the below-threshold path
    // (plan §10). Never returns null on a genuine failure.
    await assert.rejects(() =>
      uploadKimiFile("old-token", "image/png", PNG_BASE64, 0, {
        fetch: fakeFetch,
        refreshAccessToken: async () => null,
      }),
    );
    assert.equal(fetchCalls, 1);
  });

  it("throws without retrying when refresh returns the current token", async () => {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls++;
      return unauthorizedResponse();
    };

    await assert.rejects(() =>
      uploadKimiFile("old-token", "image/png", PNG_BASE64, 0, {
        fetch: fakeFetch,
        refreshAccessToken: async () => "old-token",
      }),
    );
    assert.equal(fetchCalls, 1);
  });

  it("uploads videos with purpose=video regardless of the inline threshold", async () => {
    let form: FormData | undefined;
    const fakeFetch: typeof fetch = async (_url, init) => {
      form = init?.body as FormData;
      return fileResponse("video-1");
    };

    const result = await uploadKimiFile("token", "video/mp4", PNG_BASE64, 10 * 1024 * 1024, {
      fetch: fakeFetch,
      refreshAccessToken: async () => null,
    });

    assert.equal(result, "ms://video-1");
    assert.ok(form);
    assert.equal(form.get("purpose"), "video");
    assert.equal((form.get("file") as File).name, "upload.mp4");
  });

  it("still rejects non-media mime types without fetching", async () => {
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls++;
      return fileResponse("nope");
    };

    const result = await uploadKimiFile("token", "application/pdf", PNG_BASE64, 0, {
      fetch: fakeFetch,
      refreshAccessToken: async () => null,
    });

    assert.equal(result, null);
    assert.equal(fetchCalls, 0);
  });

  it("does not attempt refresh on non-401 failures, and surfaces the error", async () => {
    let refreshCalls = 0;
    const fakeFetch: typeof fetch = async () => new Response("server error", { status: 500 });

    await assert.rejects(() =>
      uploadKimiFile("token", "image/png", PNG_BASE64, 0, {
        fetch: fakeFetch,
        refreshAccessToken: async () => {
          refreshCalls++;
          return "unused";
        },
      }),
    );
    assert.equal(refreshCalls, 0);
  });
});

describe("resolveReasoningForLevel", () => {
  it("returns mapped reasoning entries from model config", () => {
    assert.deepEqual(resolveReasoningForLevel("none", defaultModelConfig), {
      effort: null,
      enabled: false,
    });
    assert.deepEqual(resolveReasoningForLevel("off", defaultModelConfig), {
      effort: null,
      enabled: false,
    });
    assert.deepEqual(resolveReasoningForLevel("minimal", defaultModelConfig), {
      effort: "low",
      enabled: true,
    });
    assert.deepEqual(resolveReasoningForLevel("xhigh", defaultModelConfig), {
      effort: "max",
      enabled: true,
    });
  });

  it("returns undefined for unknown reasoning levels", () => {
    assert.equal(resolveReasoningForLevel("unknown", defaultModelConfig), undefined);
  });
});

describe("resolveKimiApiKey", () => {
  it("resolves explicit pi env syntax when old pi passes it through literally", () => {
    const original = process.env.KIMI_API_KEY;
    try {
      process.env.KIMI_API_KEY = "env-key";

      assert.equal(resolveKimiApiKey("$KIMI_API_KEY"), "env-key");
      assert.equal(resolveKimiApiKey("${KIMI_API_KEY}"), "env-key");
    } finally {
      if (original === undefined) delete process.env.KIMI_API_KEY;
      else process.env.KIMI_API_KEY = original;
    }
  });

  it("preserves resolved OAuth and API keys", () => {
    assert.equal(resolveKimiApiKey("oauth-token"), "oauth-token");
    assert.equal(resolveKimiApiKey("sk-api-key"), "sk-api-key");
  });
});

describe("mergeKimiRequestHeaders", () => {
  it("adds the kimi-code-compatible chat identity while preserving caller overrides", () => {
    const headers = mergeKimiRequestHeaders("kimi-code-compatible", {
      "User-Agent": "custom-agent",
      "X-Custom": "yes",
    });

    assert.equal(headers["User-Agent"], "custom-agent");
    assert.equal(headers["X-Msh-Platform"], "kimi_code_cli");
    assert.equal(headers["X-Custom"], "yes");
  });

  it("injects no X-Msh-* and no kimi UA in native mode (defers to model/provider)", () => {
    const headers = mergeKimiRequestHeaders("native", { "X-Custom": "yes" });

    assert.equal(headers["X-Msh-Platform"], undefined);
    assert.equal(headers["User-Agent"], undefined);
    assert.equal(headers["X-Custom"], "yes");
  });
});

async function collectAsyncIterable<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("createKimiStreamSimple", () => {
  const streamModel = (overrides: Partial<Model<Api>> = {}): Model<Api> =>
    ({
      id: "kimi-for-coding-highspeed",
      name: "Kimi for Coding High Speed",
      api: "anthropic-messages",
      provider: "kimi-coding",
      baseUrl: "https://example.invalid",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32000,
      ...overrides,
    }) as Model<Api>;

  // WS-F: request behavior is read live off a factory-owned KimiRuntimeState,
  // not a module-global store. Each test builds its own state and stream fn.
  const makeStreamState = (
    partial: {
      model?: KimiResolvedModelConfig;
      modelRegistry?: KimiRuntimeState["modelRegistry"];
    } = {},
  ): KimiRuntimeState => ({
    cwd: "/tmp/kimi-test",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: partial.model ?? defaultModelConfig,
    modelExtras: {},
    projectTrusted: false,
    modelRegistry: partial.modelRegistry,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
  });

  const capturePayload = async (
    state: KimiRuntimeState,
    model: Model<Api>,
  ): Promise<JsonRecord> => {
    let captured: JsonRecord | undefined;
    const stream = createKimiStreamSimple(state)(
      model,
      { messages: [] },
      {
        apiKey: "test-key",
        reasoning: "high",
        onPayload: (payload) => {
          captured = payload as JsonRecord;
          throw new Error("payload captured");
        },
      },
    );
    await collectAsyncIterable(stream);
    assert.ok(captured);
    return captured;
  };

  it("uses the selected model's disabled reasoning capability at request time", async () => {
    const state = makeStreamState({
      model: { ...defaultModelConfig, reasoning: true, supportsThinkingType: "only" },
    });

    const payload = await capturePayload(state, streamModel({ reasoning: false }));

    assert.equal(payload.thinking, undefined);
  });

  it("uses the selected model's thinking capability instead of the standard model's", async () => {
    const state = makeStreamState({
      model: { ...defaultModelConfig, reasoning: false, supportsThinkingType: "no" },
    });
    // compat.forceAdaptiveThinking rides on the model itself post-WS-A: native
    // Kimi models carry it from Pi's own registry (models/data/kimi-coding.json);
    // the stream closure no longer injects it from a protocol flag.
    const model = streamModel({ compat: { forceAdaptiveThinking: true } }) as Model<Api> & {
      supportsThinkingType?: "only";
    };
    model.supportsThinkingType = "only";

    const payload = await capturePayload(state, model);

    // pi-ai >=0.82 builds adaptive thinking for models carrying
    // compat.forceAdaptiveThinking: enabled thinking arrives (and is kept) in
    // the adaptive shape rather than {type:"enabled", keep}.
    assert.equal((payload.thinking as JsonRecord).type, "adaptive");
  });

  it("bearer-mode 401 recovery retries with the refreshed bearer, never rewrites apiKey (plan PR 3, DoD line 646)", async () => {
    const registry = {
      async getProviderAuth(
        _provider: string,
        options?: { forceOAuthRefresh?: boolean; rejectedAccessToken?: string },
      ) {
        const token =
          options?.forceOAuthRefresh && options.rejectedAccessToken === "stale-bearer"
            ? "fresh-bearer"
            : "stale-bearer";
        return { auth: { headers: { Authorization: `Bearer ${token}` } }, source: "OAuth" };
      },
    };
    const state = makeStreamState({
      modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
    });

    const requests: Array<{ authorization: string | null; hasApiKeyHeader: boolean }> = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      requests.push({
        authorization: headers.get("authorization"),
        hasApiKeyHeader: headers.has("x-api-key"),
      });
      return new Response(
        JSON.stringify({
          error: { type: "invalid_authentication_error", message: "unauthorized" },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    };

    const stream = createKimiStreamSimple(state)(
      streamModel(),
      { messages: [] },
      {
        headers: { Authorization: "Bearer stale-bearer" },
        fetch: fakeFetch,
      },
    );
    await collectAsyncIterable(stream);

    assert.equal(requests.length, 2, "expected the initial request plus exactly one retry");
    assert.equal(requests[0]?.authorization, "Bearer stale-bearer");
    assert.equal(requests[1]?.authorization, "Bearer fresh-bearer");
    assert.equal(
      requests[0]?.hasApiKeyHeader,
      false,
      "OAuth bearer must never ride as an apiKey/x-api-key header",
    );
    assert.equal(requests[1]?.hasApiKeyHeader, false);
  });

  it("bearer-mode 401 with a refresh that doesn't rotate the credential surfaces the actionable /login kimi-coding error (plan PR 3, WS-D item 3)", async () => {
    const registry = {
      async getProviderAuth() {
        // Forced refresh keeps returning the same (already-rejected) bearer
        // — models a dead OAuth grant that cannot be rotated.
        return { auth: { headers: { Authorization: "Bearer stale-bearer" } }, source: "OAuth" };
      },
    };
    const state = makeStreamState({
      modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
    });

    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: { type: "invalid_authentication_error", message: "unauthorized" },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );

    const stream = createKimiStreamSimple(state)(
      streamModel(),
      { messages: [] },
      {
        headers: { Authorization: "Bearer stale-bearer" },
        fetch: fakeFetch,
      },
    );
    const events = await collectAsyncIterable(stream);

    const errorEvent = events.find((e) => (e as { type: string }).type === "error") as
      | { error?: { errorMessage?: string } }
      | undefined;
    assert.ok(errorEvent, "expected a terminal error event");
    assert.equal(
      errorEvent.error?.errorMessage,
      KIMI_LOGIN_REQUIRED_MESSAGE,
      "a refresh that doesn't rotate the credential must surface the actionable login message, " +
        "not the raw upstream 401 text",
    );
  });
});

describe("filterEmptyResponseStream", () => {
  it("suppresses Kimi empty-response text blocks and cleans the final message", async () => {
    const events = [
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "(Empty response:" },
      {
        type: "text_end",
        contentIndex: 0,
        content: "(Empty response: {'content': [{'type': 'thinking'}]})",
      },
      {
        type: "done",
        message: {
          content: [
            { type: "text", text: "(Empty response: {'content': []})" },
            { type: "tool_use", id: "tool-1" },
          ],
        },
      },
    ];

    const out = await collectAsyncIterable(filterEmptyResponseStream(events as never));

    assert.deepEqual(
      out.map((event) => (event as { type: string }).type),
      ["done"],
    );
    const done = out[0] as { message: { content: unknown[] } };
    assert.deepEqual(done.message.content, [{ type: "tool_use", id: "tool-1" }]);
  });

  it("passes normal text blocks through unchanged", async () => {
    const events = [
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "hello" },
      { type: "text_end", contentIndex: 0, content: "hello" },
    ];

    const out = await collectAsyncIterable(filterEmptyResponseStream(events as never));

    assert.deepEqual(out, events);
  });

  it("flushes normal text before text_end so answer text streams", async () => {
    let releaseTextEnd: (() => void) | undefined;
    const textEndReady = new Promise<void>((resolve) => {
      releaseTextEnd = resolve;
    });
    const events = [
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "hello" },
      { type: "text_end", contentIndex: 0, content: "hello" },
    ];
    async function* upstream() {
      yield events[0];
      yield events[1];
      await textEndReady;
      yield events[2];
    }

    const iterator = filterEmptyResponseStream(upstream() as never)[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), { value: events[0], done: false });
    assert.deepEqual(await iterator.next(), { value: events[1], done: false });
    releaseTextEnd?.();
    assert.deepEqual(await iterator.next(), { value: events[2], done: false });
    assert.deepEqual(await iterator.next(), { value: undefined, done: true });
  });
});
