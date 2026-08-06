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
import { createToolSchemaCache } from "../src/tool-schema.ts";
import { buildKimiRequestModelConfig, createKimiStreamSimple } from "../src/stream.ts";
import { registerKimiProviderHooks } from "../src/companion.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

// The overlay's stream context param (Message[] carries a required timestamp
// the wire tests here don't care about); cast test payloads through this.
type StreamContext = Parameters<ReturnType<typeof createKimiStreamSimple>>[1];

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

describe("buildKimiRequestModelConfig (plan PR 7, WS-H parity)", () => {
  it("echoes the request model's contextWindow/maxTokens even when resolvedModel carries neither (global overrides removed)", () => {
    // Simulates the post-Slice-B state: state.resolvedModel no longer has
    // contextWindow/maxTokens sourced from config (those config keys are
    // gone). The wire values must still come from the request model,
    // unconditionally overwritten by buildKimiRequestModelConfig — proving
    // the removal is parity-neutral (DoD: native metadata parity is exact).
    const resolvedModelWithoutLimits = {
      ...DEFAULT_KIMI_CODE_CONFIG.model,
    } as KimiRuntimeState["resolvedModel"];
    assert.equal(Object.hasOwn(resolvedModelWithoutLimits, "contextWindow"), false);
    assert.equal(Object.hasOwn(resolvedModelWithoutLimits, "maxTokens"), false);

    const requestModel = model({ contextWindow: 1048576, maxTokens: 131072 });
    const wireModelConfig = buildKimiRequestModelConfig(resolvedModelWithoutLimits, requestModel);

    assert.equal(wireModelConfig.contextWindow, requestModel.contextWindow);
    assert.equal(wireModelConfig.maxTokens, requestModel.maxTokens);
  });
});

describe("before_provider_request hook (WS-E)", () => {
  it("returns a new normalized payload without mutating the caller's (WS-E §10: replacement not mutation)", () => {
    const handler = captureRequestHook(makeState());
    const payload: JsonRecord = {
      messages: [
        { role: "developer", content: "rules" },
        // An assistant tool-call turn with empty content: normalizeKimiPayload's
        // normalizeOpenAIAssistantToolCalls deletes the empty content on a nested
        // message object. Including it pins that the hook deep-clones — a shallow
        // copy would let that nested deletion reach the caller's message.
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "c1", type: "function", function: { name: "x", arguments: "{}" } }],
        },
        { role: "user", content: "hi" },
      ],
      max_tokens: 4096,
    };
    const before = structuredClone(payload);

    const result = handler({
      type: "before_provider_request",
      model: model({ api: "openai-completions" }),
      payload,
    }) as JsonRecord;

    // developer→system (step 1) and max_tokens→max_completion_tokens (step 6).
    assert.equal((result.messages as JsonRecord[])[0]?.role, "system");
    assert.equal(result.max_completion_tokens, 4096);
    assert.equal("max_tokens" in result, false);
    // Replacement, not mutation: the effect rides on the returned object (which
    // the runner assigns to currentPayload) and the caller's payload is left
    // byte-identical (WS-E "return a new payload").
    assert.notStrictEqual(result, payload);
    assert.deepEqual(payload, before, "the hook must not mutate the caller's payload");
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
    // records the payload it received (in a holder to sidestep control-flow
    // narrowing) and returns its own replacement carrying a marker. Recording
    // what it saw proves the runner threaded the prior handler's output into it,
    // not merely that both effects landed on the original input.
    const captured: { ext2?: JsonRecord } = {};
    const ext2 = (event: BeforeProviderRequestEvent): JsonRecord => {
      captured.ext2 = event.payload as JsonRecord;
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
    const kimiFirst = await runRequestChain([kimi, ext2], m, makePayload());
    const ext2Saw = captured.ext2 as JsonRecord;
    assert.ok(ext2Saw, "the second extension must run after the Kimi hook");
    assert.equal(ext2Saw.max_completion_tokens, 4096, "ext2 must see Kimi's normalized output");
    assert.equal((ext2Saw.messages as JsonRecord[])[0]?.role, "system");
    assert.equal(
      kimiFirst.marker_from_ext2,
      "present",
      "the Kimi hook must compose with a later extension's field",
    );
    assert.equal(kimiFirst.max_completion_tokens, 4096);

    // Ext2 first: the Kimi hook normalizes the prior extension's output and the
    // foreign marker survives the normalization.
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
      // Seed an unconfigured temperature; the overlay's step 6 deletes it. Its
      // absence in the captured payload is the normalization witness.
      { messages: [], temperature: 0.7 } as unknown as StreamContext,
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
    // Temperature dropped proves normalizeKimiPayload already ran at the overlay
    // before the caller's throwing onPayload. (prompt_cache_key is no longer
    // auto-injected — C3.2 — so it cannot serve as the witness anymore.)
    assert.equal(captured?.temperature, undefined);
  });

  it("does not auto-inject prompt_cache_key from sessionId, but honors an explicit override (C3.2)", async () => {
    const state = makeState();

    let fromSession: JsonRecord | undefined;
    await collect(
      createKimiStreamSimple(state)(
        model({ api: "openai-completions" }),
        { messages: [{ role: "user", content: "hi" }] } as unknown as StreamContext,
        {
          apiKey: "test-key",
          sessionId: "sess-only",
          onPayload: (payload) => {
            fromSession = payload as JsonRecord;
          },
        },
      ),
    );
    assert.equal(fromSession?.prompt_cache_key, undefined);

    let fromOverride: JsonRecord | undefined;
    await collect(
      createKimiStreamSimple(state)(
        model({ api: "openai-completions" }),
        { messages: [{ role: "user", content: "hi" }] } as unknown as StreamContext,
        {
          apiKey: "test-key",
          sessionId: "sess-only",
          prompt_cache_key: "explicit-key",
          onPayload: (payload) => {
            fromOverride = payload as JsonRecord;
          },
        } as Parameters<ReturnType<typeof createKimiStreamSimple>>[2],
      ),
    );
    assert.equal(fromOverride?.prompt_cache_key, "explicit-key");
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

  it("threads state.reasoningKey through buildNormalizeCtx into the wire back-fill (R2)", () => {
    // Pins the thread state.reasoningKey -> buildNormalizeCtx -> payload ctx: a
    // non-default key must reach the preserved-thinking back-fill, so a future
    // edit that drops `reasoningKey: state.reasoningKey` from buildNormalizeCtx
    // (compiles fine — the field is optional) is caught, not masked by the
    // fail-closed default. buildNormalizeCtx omits reasoning, so for a normal
    // model resolveThinkingLevel is undefined and the incoming thinking block
    // survives verbatim, letting the openai-completions back-fill run.
    const state = makeState({ reasoningKey: "reasoning" });
    const handler = captureRequestHook(state);
    const payload: JsonRecord = {
      thinking: { type: "enabled", keep: "all" },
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

    const result = handler({
      type: "before_provider_request",
      model: model(),
      payload,
    }) as JsonRecord;

    const messages = result.messages as JsonRecord[];
    assert.equal(messages[0]?.reasoning, "", "state.reasoningKey must reach the wire back-fill");
    assert.equal(messages[0]?.reasoning_content, undefined);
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
