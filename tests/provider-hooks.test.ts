/**
 * WS-E hook split (plan PR 4): the before_provider_request hook is scoped on
 * event.model.provider (the request's model, never ctx.model) and delegates to
 * the pure, idempotent normalizeKimiPayload. The overlay stays the fail-closed
 * owner of the wire, re-normalizing after any hook runs so a hook invoked with a
 * reasoning-less ctx cannot leave a divergent effort on the wire. Header cases
 * arrive in Commit 7.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  BeforeProviderHeadersEvent,
  BeforeProviderRequestEvent,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { KIMI_CODE_USER_AGENT } from "../src/constants.ts";
import type { IdentityMode } from "../src/identity-modes.ts";
import { type JsonRecord, normalizeKimiPayload } from "../src/payload.ts";
import { createToolSchemaCache } from "../src/schema-dedup.ts";
import { buildKimiRequestModelConfig, createKimiStreamSimple } from "../src/stream.ts";
import { registerKimiProviderHooks } from "../src/companion.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

function makeState(overrides: Partial<KimiRuntimeState> = {}): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-hooks",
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
    api: "openai-completions",
    provider: "kimi-coding",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 32000,
    ...overrides,
  }) as Model<Api>;

// Capture the before_provider_request handler registered on a fake ExtensionAPI.
function captureRequestHook(
  state: KimiRuntimeState,
): (event: BeforeProviderRequestEvent) => unknown {
  let handler: ((event: BeforeProviderRequestEvent) => unknown) | undefined;
  const pi = {
    on(name: string, fn: (event: BeforeProviderRequestEvent) => unknown) {
      if (name === "before_provider_request") handler = fn;
    },
  } as unknown as ExtensionAPI;
  registerKimiProviderHooks(pi, state);
  assert.ok(handler, "expected registerKimiProviderHooks to register before_provider_request");
  return handler;
}

// Capture the before_provider_headers handler registered on a fake ExtensionAPI.
function captureHeadersHook(state: KimiRuntimeState): (event: BeforeProviderHeadersEvent) => void {
  let handler: ((event: BeforeProviderHeadersEvent) => void) | undefined;
  const pi = {
    on(name: string, fn: (event: BeforeProviderHeadersEvent) => void) {
      if (name === "before_provider_headers") handler = fn;
    },
  } as unknown as ExtensionAPI;
  registerKimiProviderHooks(pi, state);
  assert.ok(handler, "expected registerKimiProviderHooks to register before_provider_headers");
  return handler;
}

function stateWithIdentityMode(mode: IdentityMode): KimiRuntimeState {
  return makeState({
    config: { ...DEFAULT_KIMI_CODE_CONFIG, provider: { mode: "native", identityHeaders: mode } },
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

// Faithful emulation of the fork runner's before_provider_request chain
// (packages/coding-agent/src/core/extensions/runner.ts emitBeforeProviderRequest):
// handlers run in extension order and each handler's non-undefined return
// replaces currentPayload for the next handler. Async to mirror the runner's
// awaited dispatch.
async function runRequestChain(
  handlers: Array<(event: BeforeProviderRequestEvent) => unknown>,
  m: Model<Api>,
  initial: JsonRecord,
): Promise<JsonRecord> {
  let currentPayload: unknown = initial;
  for (const handler of handlers) {
    const result = await handler({
      type: "before_provider_request",
      model: m,
      payload: currentPayload as JsonRecord,
    });
    if (result !== undefined) currentPayload = result;
  }
  return currentPayload as JsonRecord;
}

describe("before_provider_request hook (WS-E)", () => {
  it("normalizes the payload when event.model.provider is kimi-coding", () => {
    const handler = captureRequestHook(makeState());
    const payload: JsonRecord = {
      messages: [
        { role: "developer", content: "rules" },
        { role: "user", content: "hi" },
      ],
      max_tokens: 4096,
    };

    const result = handler({
      type: "before_provider_request",
      model: model({ api: "openai-completions" }),
      payload,
    }) as JsonRecord;

    // developer→system (step 1) and max_tokens→max_completion_tokens (step 6).
    assert.equal((result.messages as JsonRecord[])[0]?.role, "system");
    assert.equal(result.max_completion_tokens, 4096);
    assert.equal("max_tokens" in result, false);
    // Replacement contract: the handler returns the normalized payload the
    // runner assigns to currentPayload (same reference, mutated in place).
    assert.strictEqual(result, payload);
  });

  it("leaves a non-Kimi request byte-identical and returns undefined (B3 scoping)", () => {
    const handler = captureRequestHook(makeState());
    const payload: JsonRecord = {
      messages: [{ role: "developer", content: "rules" }],
      max_tokens: 4096,
    };
    const before = structuredClone(payload);

    const result = handler({
      type: "before_provider_request",
      model: model({ provider: "openai", api: "openai-completions" }),
      payload,
    });

    assert.equal(result, undefined);
    assert.deepEqual(payload, before, "a non-Kimi payload must be untouched");
  });

  it("is idempotent: re-running the hook is a no-op on the second pass", () => {
    const handler = captureRequestHook(makeState());
    const payload: JsonRecord = {
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 4096,
      tool_choice: "required",
      extra_body: { foo: "bar" },
    };
    const m = model({ api: "openai-completions" });

    const once = handler({ type: "before_provider_request", model: m, payload }) as JsonRecord;
    const snapshot = structuredClone(once);
    const twice = handler({
      type: "before_provider_request",
      model: m,
      payload: once,
    }) as JsonRecord;

    assert.deepEqual(twice, snapshot, "second normalization must not change the payload");
    assert.equal(twice.tool_choice, "auto");
    assert.equal(twice.foo, "bar");
    assert.equal("extra_body" in twice, false);
  });

  it("threads through a second extension in chain order (WS-E §10: ordering with a second extension)", async () => {
    const kimi = captureRequestHook(makeState());
    // A foreign, provider-agnostic extension's before_provider_request handler:
    // records the payload it received and returns its own replacement carrying a
    // marker. Recording what it saw proves the runner threaded the prior
    // handler's output into it, not merely that both effects landed on the
    // original input.
    let seenByExt2: JsonRecord | undefined;
    const ext2 = (event: BeforeProviderRequestEvent): JsonRecord => {
      seenByExt2 = event.payload as JsonRecord;
      return { ...(event.payload as JsonRecord), marker_from_ext2: "present" };
    };
    const makePayload = (): JsonRecord => ({
      messages: [
        { role: "developer", content: "rules" },
        { role: "user", content: "hi" },
      ],
      max_tokens: 4096,
    });
    const m = model({ api: "openai-completions" });

    // Kimi first: the second extension must observe the already-normalized payload.
    seenByExt2 = undefined;
    const kimiFirst = await runRequestChain([kimi, ext2], m, makePayload());
    assert.equal(seenByExt2?.max_completion_tokens, 4096, "ext2 must see Kimi's normalized output");
    assert.equal((seenByExt2?.messages as JsonRecord[])[0]?.role, "system");
    assert.equal(
      kimiFirst.marker_from_ext2,
      "present",
      "the Kimi hook must compose with a later extension's field",
    );
    assert.equal(kimiFirst.max_completion_tokens, 4096);

    // Ext2 first: the Kimi hook normalizes the prior extension's output and the
    // foreign marker survives the normalization.
    seenByExt2 = undefined;
    const ext2First = await runRequestChain([ext2, kimi], m, makePayload());
    assert.equal((ext2First.messages as JsonRecord[])[0]?.role, "system");
    assert.equal(ext2First.max_completion_tokens, 4096);
    assert.equal(
      ext2First.marker_from_ext2,
      "present",
      "Kimi normalization must preserve a prior extension's field",
    );
  });

  it("overlay applies normalizeKimiPayload fail-closed even when the caller's onPayload throws (B4)", async () => {
    const state = makeState();
    let captured: JsonRecord | undefined;
    const stream = createKimiStreamSimple(state)(
      model({ api: "anthropic-messages" }),
      { messages: [] },
      {
        apiKey: "test-key",
        sessionId: "sess-b4",
        onPayload: (payload) => {
          captured = payload as JsonRecord;
          throw new Error("hook failure");
        },
      },
    );
    await collect(stream);

    assert.ok(captured, "the overlay must normalize before the caller's onPayload runs");
    // prompt_cache_key injection (step 3) proves normalization already happened
    // at the overlay before the caller's throwing onPayload ran.
    assert.equal(captured?.prompt_cache_key, "sess-b4");
  });

  it("the overlay's fail-closed second pass restores the effort a reasoning-less hook clobbered (only-thinking model)", async () => {
    const state = makeState();
    // supportsThinkingType/supportEfforts/defaultEffort ride on the model object
    // (buildKimiRequestModelConfig reads them from there).
    const onlyModel = model({
      api: "anthropic-messages",
      reasoning: true,
      ...({
        supportsThinkingType: "only",
        supportEfforts: ["low", "high"],
        defaultEffort: "low",
      } as Partial<Model<Api>>),
    });

    let body: JsonRecord | undefined;
    const fakeFetch: typeof fetch = async (_url, init) => {
      body = init?.body ? (JSON.parse(String(init.body)) as JsonRecord) : undefined;
      throw new Error("intercepted before the network boundary");
    };

    const stream = createKimiStreamSimple(state)(
      onlyModel,
      { messages: [] },
      {
        apiKey: "test-key",
        reasoning: "high",
        fetch: fakeFetch,
        // Simulate the registered hook re-normalizing with no reasoning ctx,
        // which alone would drop the effort from "high" to the default "low".
        onPayload: (payload) =>
          normalizeKimiPayload(payload as JsonRecord, {
            api: "anthropic-messages",
            schemaCache: state.schemaCache,
            cacheRetention: "short",
            modelConfig: buildKimiRequestModelConfig(state.resolvedModel, onlyModel),
          }),
      },
    );
    await collect(stream);

    assert.ok(body, "expected the request to reach the wire boundary");
    const thinking = body?.thinking as JsonRecord | undefined;
    assert.equal(
      thinking?.effort,
      "high",
      "the overlay's second pass must restore the chosen effort",
    );
  });
});

describe("before_provider_headers hook (WS-E identity middleware)", () => {
  const invoke = (state: KimiRuntimeState, event: Partial<BeforeProviderHeadersEvent> = {}) => {
    const headers: Record<string, string | null> =
      (event.headers as Record<string, string | null>) ?? {};
    captureHeadersHook(state)({
      type: "before_provider_headers",
      model: model(),
      headers,
      ...event,
    });
    return headers;
  };

  it("injects the full kimi-code identity in kimi-code-compatible mode", () => {
    const headers = invoke(stateWithIdentityMode("kimi-code-compatible"));
    assert.equal(headers["X-Msh-Platform"], "kimi_code_cli");
    assert.equal(headers["User-Agent"], KIMI_CODE_USER_AGENT);
  });

  it("injects no X-Msh-* and no kimi UA in native mode", () => {
    const headers = invoke(stateWithIdentityMode("native"));
    assert.equal(headers["X-Msh-Platform"], undefined);
    assert.equal(headers["User-Agent"], undefined);
  });

  it("is scoped on event.model.provider: a non-Kimi request is untouched (B3)", () => {
    const headers = invoke(stateWithIdentityMode("kimi-code-compatible"), {
      model: model({ provider: "openai" }),
    });
    assert.deepEqual(headers, {});
  });

  it("fires for a Kimi model the session did not select (cross-provider bare Agent)", () => {
    // The event's model is kimi-coding even though this factory's state is a
    // different session — identity still applies (scoping is on event.model).
    const headers = invoke(stateWithIdentityMode("kimi-code-compatible"), {
      model: model({ id: "k3" }),
    });
    assert.equal(headers["X-Msh-Platform"], "kimi_code_cli");
  });

  it("preserves a caller's deliberate null suppression", () => {
    const headers = invoke(stateWithIdentityMode("kimi-code-compatible"), {
      headers: { "X-Msh-Platform": null },
    });
    assert.equal(headers["X-Msh-Platform"], null);
  });

  it("never lets custom headers override auth / content-negotiation / X-Msh-*", () => {
    const original = process.env.KIMI_CODE_CUSTOM_HEADERS;
    process.env.KIMI_CODE_CUSTOM_HEADERS =
      "authorization: leaked\nx-msh-version: fake\ncontent-type: text/plain\nX-Gateway: internal";
    try {
      const headers = invoke(stateWithIdentityMode("kimi-code-compatible"));
      assert.equal(headers.authorization, undefined);
      assert.equal(headers["content-type"], undefined);
      assert.notEqual(headers["X-Msh-Version"], "fake");
      // A non-reserved custom header still lands.
      assert.equal(headers["X-Gateway"], "internal");
    } finally {
      if (original === undefined) delete process.env.KIMI_CODE_CUSTOM_HEADERS;
      else process.env.KIMI_CODE_CUSTOM_HEADERS = original;
    }
  });
});
