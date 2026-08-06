/**
 * WS-A item 1: streamSimpleKimi dispatches purely on the model's canonical
 * `api` (never a module-global protocol flag, never a custom `kimi-*` id).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";

import { streamSimpleKimi } from "../src/stream.ts";

async function collectAsyncIterable<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

function model(api: Api, overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "k3",
    name: "Kimi K3",
    api,
    provider: "kimi-coding",
    baseUrl: "https://example.invalid/wire",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 131072,
    ...overrides,
  } as Model<Api>;
}

async function capturePayload(m: Model<Api>): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const stream = streamSimpleKimi(
    m,
    { messages: [] },
    {
      apiKey: "test-key",
      onPayload: (payload) => {
        captured = payload as Record<string, unknown>;
        throw new Error("payload captured");
      },
    },
  );
  await collectAsyncIterable(stream);
  assert.ok(captured, "expected onPayload to be invoked before the request went out");
  return captured;
}

describe("streamSimpleKimi dispatch by canonical model.api", () => {
  it("routes an anthropic-messages model through the anthropic serializer", async () => {
    const payload = await capturePayload(model("anthropic-messages"));
    // Only pi-ai's anthropic-messages serializer emits max_tokens natively;
    // applyKimiPayloadMutations only renames it away for openai-completions.
    assert.ok("max_tokens" in payload, "expected the anthropic wire shape (max_tokens)");
    assert.equal("max_completion_tokens" in payload, false);
  });

  it("routes an openai-completions model through the openai serializer", async () => {
    const payload = await capturePayload(model("openai-completions"));
    assert.ok(
      "max_completion_tokens" in payload,
      "expected the openai-completions wire shape (max_completion_tokens)",
    );
    assert.equal("max_tokens" in payload, false);
  });
});

describe("src/constants.ts", () => {
  it("no longer exports a custom kimi-* api id or its constructor", async () => {
    const constants = (await import("../src/constants.ts")) as Record<string, unknown>;
    assert.equal(constants.getKimiApiType, undefined);
    assert.equal(constants.KIMI_API_TYPE, undefined);
    assert.equal(constants.KIMI_GLOBAL_FALLBACK_SOURCE_ID, undefined);
  });
});
