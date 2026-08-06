/**
 * WS-F acceptance (plan PR 4): factory-owned state. Two KimiRuntimeState-backed
 * factories in one process never leak request behavior into one another —
 * independent resolved config, independent upload caches, independent
 * tool-schema memoization — and reloading one does not disturb a stream bound to
 * the other. Identity-mode isolation is covered separately in
 * provider-hooks/headers tests (Commit 6/7).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";

import { DEFAULT_KIMI_CODE_CONFIG, type KimiResolvedModelConfig } from "../src/config.ts";
import { applyKimiPayloadMutations, type JsonRecord } from "../src/payload.ts";
import { createToolSchemaCache, optimizeToolSchemas } from "../src/tool-schema.ts";
import { buildBareCallerKimiState, createKimiStreamSimple } from "../src/stream.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

// A real 2x2 PNG: the image gate refuses non-image bytes before upload, so the
// upload-cache isolation test must carry genuine image bytes.
const ISO_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWM0TjvznwEImBigAAAj3wJoZVlOTgAAAABJRU5ErkJggg==";

function makeState(overrides: Partial<KimiRuntimeState> = {}): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-iso",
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

const model = (overrides: Partial<Model<Api>> = {}): Model<Api> =>
  ({
    id: "kimi-for-coding",
    name: "Kimi for Coding",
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

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function capturePayload(state: KimiRuntimeState, m: Model<Api>): Promise<JsonRecord> {
  let captured: JsonRecord | undefined;
  const stream = createKimiStreamSimple(state)(
    m,
    { messages: [] },
    {
      apiKey: "test-key",
      onPayload: (payload) => {
        captured = payload as JsonRecord;
        throw new Error("payload captured");
      },
    },
  );
  await collect(stream);
  assert.ok(captured);
  return captured;
}

describe("factory-owned state isolation (WS-F)", () => {
  it("each stream closure reads its own resolved config — no cross-talk on the output cap", async () => {
    const resolvedFor = (cap: number): KimiResolvedModelConfig => ({
      ...DEFAULT_KIMI_CODE_CONFIG.model,
      generation: { maxCompletionTokens: cap },
    });
    const stateA = makeState({ resolvedModel: resolvedFor(100) });
    const stateB = makeState({ resolvedModel: resolvedFor(5000) });

    const payloadA = await capturePayload(stateA, model());
    const payloadB = await capturePayload(stateB, model());

    // Anthropic wire caps land on max_tokens; each closure applied its own
    // factory's generation cap, never the other's.
    assert.equal(payloadA.max_tokens, 100);
    assert.equal(payloadB.max_tokens, 5000);
  });

  it("upload caches are independent — an upload cached in factory A is not served to factory B", async () => {
    let uploads = 0;
    const upload = async () => {
      uploads++;
      return "ms://uploaded";
    };
    const makePayload = (): JsonRecord => ({
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${ISO_PNG_B64}` } },
          ],
        },
      ],
    });
    const cacheA = new Map<string, string>();
    const cacheB = new Map<string, string>();
    const ctx = (uploadCache: Map<string, string>) => ({
      api: "openai-completions" as const,
      upload,
      uploadCacheScope: "acct",
      uploadCache,
      cacheRetention: "short" as const,
      modelConfig: { ...DEFAULT_KIMI_CODE_CONFIG.model } as KimiResolvedModelConfig,
    });

    await applyKimiPayloadMutations(makePayload(), ctx(cacheA));
    assert.equal(uploads, 1);
    // Same content, same factory-A cache: served from cache, no second upload.
    await applyKimiPayloadMutations(makePayload(), ctx(cacheA));
    assert.equal(uploads, 1);
    // Same content, factory-B cache: B never saw A's entry, so it uploads again.
    await applyKimiPayloadMutations(makePayload(), ctx(cacheB));
    assert.equal(uploads, 2);
    assert.equal(cacheB.size, 1);
  });

  it("tool-schema memoization is instance-owned — factory A's memo is not served to factory B", () => {
    const bigDescription = "x".repeat(20_000);
    const tools = [
      {
        type: "function",
        function: {
          name: "huge",
          description: "test",
          parameters: {
            type: "object",
            properties: {
              a: { type: "string", description: bigDescription },
              b: { type: "string", description: bigDescription },
            },
          },
        },
      },
    ];
    const cacheA = createToolSchemaCache();
    const cacheB = createToolSchemaCache();

    const a1 = optimizeToolSchemas(tools, cacheA);
    const a2 = optimizeToolSchemas(tools, cacheA);
    assert.strictEqual(a1, a2, "same factory + same input returns the memoized result");

    const b1 = optimizeToolSchemas(tools, cacheB);
    assert.notStrictEqual(b1, a1, "factory B computes its own result, never A's memo");
  });

  it("reloading one factory does not disturb a stream bound to the other", async () => {
    const stateA = makeState({
      resolvedModel: {
        ...DEFAULT_KIMI_CODE_CONFIG.model,
        generation: { maxCompletionTokens: 100 },
      },
    });
    const stateB = makeState({
      resolvedModel: {
        ...DEFAULT_KIMI_CODE_CONFIG.model,
        generation: { maxCompletionTokens: 5000 },
      },
    });

    const before = await capturePayload(stateB, model());
    // Simulate factory A reloading to a different cap mid-flight.
    stateA.resolvedModel = {
      ...DEFAULT_KIMI_CODE_CONFIG.model,
      generation: { maxCompletionTokens: 999999 },
    };
    const after = await capturePayload(stateB, model());

    assert.equal(before.max_tokens, 5000);
    assert.equal(after.max_tokens, 5000, "factory B is unaffected by factory A's reload");
  });

  it("buildBareCallerKimiState deep-clones the default config — a bare caller cannot corrupt the shared module default", () => {
    const state = buildBareCallerKimiState(model());
    const originalThreshold = DEFAULT_KIMI_CODE_CONFIG.uploads.thresholdBytes;

    state.config.uploads.thresholdBytes = 1;

    assert.notEqual(
      DEFAULT_KIMI_CODE_CONFIG.uploads.thresholdBytes,
      1,
      "mutating the bare-caller state must not leak into the process-wide default",
    );
    assert.equal(DEFAULT_KIMI_CODE_CONFIG.uploads.thresholdBytes, originalThreshold);
    assert.notStrictEqual(
      state.config.uploads,
      DEFAULT_KIMI_CODE_CONFIG.uploads,
      "the clone must not share the default's nested object references",
    );
  });

  it("buildBareCallerKimiState gives each call its own upload cache and schema cache", () => {
    const stateA = buildBareCallerKimiState(model());
    const stateB = buildBareCallerKimiState(model());

    assert.notStrictEqual(
      stateA.uploadCache,
      stateB.uploadCache,
      "two bare callers must never share an upload cache (WS-F isolation)",
    );
    assert.notStrictEqual(
      stateA.schemaCache,
      stateB.schemaCache,
      "two bare callers must never share a tool-schema cache (WS-F isolation)",
    );
  });
});
