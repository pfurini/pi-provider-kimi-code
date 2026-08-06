/**
 * R3 (plan PR 5, §4.4 troubleshooting): the streaming overlay captures the
 * server's `x-trace-id` response header into factory-owned KimiRuntimeState and
 * chains through to any caller-supplied `options.onResponse`. Capture runs on
 * the real streaming path (the overlay binds `onResponse` on the options it
 * passes to pi-ai's adapter), not a hand-built after_provider_response event —
 * verify at implementation time the fork emits onResponse on the overlay path
 * (it does: openai-completions.ts:250 / anthropic-messages.ts:567).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import { createKimiStreamSimple } from "../src/stream.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

function makeState(overrides: Partial<KimiRuntimeState> = {}): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-trace",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
    ...overrides,
  };
}

const overrideModel = (overrides: Partial<Model<Api>> = {}): Model<Api> =>
  ({
    id: "kimi-for-coding",
    name: "Kimi for Coding",
    // openai-completions is the kimi override transport where x-trace-id is the
    // documented server troubleshooting id; its SSE shape is also the simplest
    // to synthesize here.
    api: "openai-completions",
    provider: "kimi-coding",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 32000,
    ...overrides,
  }) as Model<Api>;

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

// A well-formed, complete openai-completions SSE body so the adapter resolves
// the response (firing onResponse) and drains cleanly.
function sseStreamResponse(extraHeaders: Record<string, string>): Response {
  const body =
    'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"kimi",' +
    '"choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"kimi",' +
    '"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...extraHeaders },
  });
}

describe("x-trace-id capture (R3)", () => {
  it("captures the response x-trace-id into runtime state and chains the caller onResponse", async () => {
    const state = makeState();
    const seenByCaller: Array<{ status: number; traceId: string | undefined }> = [];

    const fakeFetch: typeof fetch = async () => sseStreamResponse({ "x-trace-id": "trace-abc123" });

    const stream = createKimiStreamSimple(state)(
      overrideModel(),
      { messages: [] },
      {
        apiKey: "test-key",
        fetch: fakeFetch,
        onResponse: (response) => {
          seenByCaller.push({
            status: response.status,
            traceId: response.headers["x-trace-id"],
          });
        },
      },
    );
    await collect(stream);

    assert.equal(state.lastTraceId, "trace-abc123", "overlay captures x-trace-id into state");
    assert.equal(
      seenByCaller.length,
      1,
      "caller-supplied onResponse is still invoked exactly once",
    );
    assert.equal(seenByCaller[0]?.status, 200);
    assert.equal(
      seenByCaller[0]?.traceId,
      "trace-abc123",
      "the caller sees the same response object (chaining, not replacement)",
    );
  });

  it("leaves lastTraceId undefined when the server omits x-trace-id", async () => {
    const state = makeState();
    const fakeFetch: typeof fetch = async () => sseStreamResponse({});

    const stream = createKimiStreamSimple(state)(
      overrideModel(),
      { messages: [] },
      { apiKey: "test-key", fetch: fakeFetch },
    );
    await collect(stream);

    assert.equal(state.lastTraceId, undefined);
  });
});
