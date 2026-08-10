/**
 * Characterization of Pi's provider-composer contract (plan §4.2, ported from the
 * Appendix harness). PR 1: these assert CURRENT behavior only — in particular the
 * api-mismatch skip is silent today; the startup warning is target behavior owned
 * by PR 2 and must not be asserted here (plan review I10).
 *
 * Runs against the installed Pi build (the pinned fork via `npm run setup:pi-fork`).
 * The composer module is not part of pi-coding-agent's `exports` map, so it is
 * imported by file URL, which bypasses exports restrictions.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import type { Context, Model, Api, Provider } from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { assertNativeKimiApiMatchesOverlay, buildOverrideModels } from "../src/models.ts";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { createKimiStreamSimple } from "../src/stream.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import { DEFAULT_REASONING_KEY, type KimiRuntimeState } from "../src/runtime-state.ts";
import { BMP_HEADER, makeImage, toDataUrl } from "./image-fixtures.ts";

type ComposeModelProvider = (
  providerId: string,
  base: Provider,
  config: { getProvider: (id: string) => unknown },
  extension: Record<string, unknown>,
) => Provider;

let composeModelProvider: ComposeModelProvider;

before(async () => {
  const composerUrl = new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js",
    import.meta.url,
  );
  const module = (await import(composerUrl.href)) as { composeModelProvider: ComposeModelProvider };
  composeModelProvider = module.composeModelProvider;
});

const shape = (m: Model<Api>) => ({
  id: m.id,
  api: m.api,
  ctx: m.contextWindow,
  max: m.maxTokens,
  compat: JSON.stringify(m.compat),
  tlm: Boolean(m.thinkingLevelMap),
  ua: m.headers?.["User-Agent"],
});

const config = { getProvider: () => undefined };

function drainedEvents(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  return (async () => {
    const events: unknown[] = [];
    for await (const event of stream) events.push(event);
    return events;
  })();
}

describe("provider composer contract (current behavior)", () => {
  it("an overlay without models passes native models through field-for-field", () => {
    const base = kimiCodingProvider();
    const composed = composeModelProvider("kimi-coding", base, config, {
      api: "anthropic-messages",
      streamSimple: () => (async function* () {})(),
    });
    assert.deepEqual(composed.getModels().map(shape), base.getModels().map(shape));
  });

  it("native auth is inherited when the extension registers neither oauth nor apiKey", () => {
    const base = kimiCodingProvider();
    const composed = composeModelProvider("kimi-coding", base, config, {
      api: "anthropic-messages",
      streamSimple: () => (async function* () {})(),
    });
    assert.ok(composed.auth.apiKey, "native apiKey auth inherited");
    assert.equal(composed.auth.oauth?.name, "Kimi Code (subscription)");
  });

  it("the native kimi-coding provider declares no refreshModels", () => {
    assert.equal(kimiCodingProvider().refreshModels, undefined);
  });

  it("stream() and streamSimple() both route into a matching-api overlay", async () => {
    const base = kimiCodingProvider();
    let overlayCalls = 0;
    const composed = composeModelProvider("kimi-coding", base, config, {
      api: "anthropic-messages",
      streamSimple: () => {
        overlayCalls++;
        return (async function* () {})();
      },
    });
    const k3 = composed.getModels().find((m) => m.id === "k3");
    assert.ok(k3);

    await drainedEvents(composed.stream(k3, { messages: [] }, {}));
    assert.equal(overlayCalls, 1, "stream() reaches the overlay");

    await drainedEvents(composed.streamSimple(k3, { messages: [] }, {}));
    assert.equal(overlayCalls, 2, "streamSimple() reaches the overlay");
  });

  it("an api mismatch skips the overlay silently and falls through to native (no warning today)", async () => {
    const base = kimiCodingProvider();
    let overlayCalls = 0;
    const composed = composeModelProvider("kimi-coding", base, config, {
      api: "openai-completions", // native Kimi models are anthropic-messages
      streamSimple: () => {
        overlayCalls++;
        return (async function* () {})();
      },
    });
    const k3 = composed.getModels().find((m) => m.id === "k3");
    assert.ok(k3);
    // Unroutable base URL so the native fallthrough fails fast locally instead of
    // reaching the real endpoint; the point is WHERE dispatch went, not the result.
    const offline: Model<Api> = { ...k3, baseUrl: "http://127.0.0.1:1/anthropic" };

    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    let events: Array<{ type?: string }>;
    try {
      events = (await drainedEvents(composed.stream(offline, { messages: [] }, {}))) as Array<{
        type?: string;
      }>;
    } finally {
      console.warn = originalWarn;
    }
    // The native path failed at the unroutable endpoint (a terminal error event) —
    // proving dispatch fell through to native rather than reaching the overlay.
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "error");
    assert.equal(overlayCalls, 0, "overlay never invoked on api mismatch");
    assert.equal(
      warnings.length,
      0,
      "current behavior: the skip is silent (PR 2 adds the warning)",
    );
  });

  it("a request-time overlay throw surfaces as a terminal error event — no fallback to native", async () => {
    const base = kimiCodingProvider();
    const composed = composeModelProvider("kimi-coding", base, config, {
      api: "anthropic-messages",
      streamSimple: () => {
        throw new Error("overlay request-time failure");
      },
    });
    const k3 = composed.getModels().find((m) => m.id === "k3");
    assert.ok(k3);
    // Composition-time failure restoring the native provider is a ModelRuntime
    // behavior (model-runtime.ts:258-262), asserted by the fork's own suite; this
    // package-level test pins the request-time half of the distinction (review I11):
    // the caller sees the overlay's error (as a stream error event), never a silent
    // retry through the native provider.
    const events = (await drainedEvents(composed.stream(k3, { messages: [] }, {}))) as Array<{
      type?: string;
      error?: { errorMessage?: string };
      errorMessage?: string;
    }>;
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "error");
    const message = JSON.stringify(events[0]);
    assert.ok(
      message.includes("overlay request-time failure"),
      `error event carries the overlay error: ${message}`,
    );
  });

  it("the package's own startup assertion warns on a synthesized api mismatch (PR 2, §10 I10)", () => {
    // Distinct from the "no warning today" case above, which pins Pi's
    // composer staying silent on dispatch (unchanged, review I10). This pins
    // the package-level guard that runs before registration: reading the
    // real native model list and corrupting one entry's api reproduces
    // exactly the silent-inert condition the composer test above proves is
    // otherwise unobservable. The corrupted api must be a genuinely foreign one
    // (not openai-completions — under PROVIDER_ID that is our own override
    // clone, which the guard now skips as benign).
    const nativeModels = kimiCodingProvider().getModels();
    const mismatched = nativeModels.map((m, i) =>
      i === 0 ? ({ ...m, api: "openai-responses" } as Model<Api>) : m,
    );
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      assertNativeKimiApiMatchesOverlay(mismatched, "anthropic-messages");
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(mismatched[0]!.id));
  });
});

// =============================================================================
// Fail-closed overlay image-gate backstop (deep-review correctness-failclosed,
// stream.ts pass-2). A DOWNSTREAM before_provider_request hook (the caller's
// options.onPayload, fired AFTER our pass-1) can inject a raw image the pass-1
// gate/compression never saw. Pass-2 must re-run the full mutation pipeline so
// such an injection is still gated (unsupported formats) and compressed
// (oversized supported formats) before the wire — "unsupported formats refused
// at all three layers and provably cannot reach the wire".
// =============================================================================

function makeBackstopState(): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-overlay-backstop",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
    reasoningKey: DEFAULT_REASONING_KEY,
  };
}

// A well-formed, empty openai-completions SSE (role/text delta, stop, [DONE]) so
// the stream drains normally rather than dropping into the thrown-error catch
// (stream.ts:561), which would touch the undefined state.modelRegistry.
function okSse(): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 1,
      model: "kimi",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const body =
    chunk({ role: "assistant", content: "ok" }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of iterable) void _event;
}

// Drive an override (openai-completions) request whose DOWNSTREAM onPayload
// injects `injectedBlock` as a fresh user message AFTER the overlay's pass-1,
// then return the finalized wire payload. Pass-2 mutates the payload in place
// (the gate reassigns message.content[i]; compression rewrites block.image_url),
// so the object the downstream hook returns is the same one that reaches the
// wire — captured directly, no request-body plumbing needed.
async function captureWireAfterInjection(
  overrideModel: Model<Api>,
  injectedBlock: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const state = makeBackstopState();
  let capturedWire: Record<string, unknown> | undefined;
  const fetchStub: typeof fetch = async () => okSse();
  const stream = createKimiStreamSimple(state)(
    overrideModel,
    { messages: [{ role: "user", content: "describe the image", timestamp: 0 }] } as Context,
    {
      apiKey: "test-key",
      fetch: fetchStub,
      // The downstream hook: inject a raw image the overlay's pass-1 never saw.
      onPayload: (payload) => {
        const p = payload as Record<string, unknown>;
        const messages = p.messages as Array<Record<string, unknown>>;
        messages.push({ role: "user", content: [injectedBlock] });
        capturedWire = p;
        return p;
      },
    },
  );
  await drain(stream);
  assert.ok(capturedWire, "the overlay never produced a wire payload");
  return capturedWire;
}

function injectedImageUrl(wire: Record<string, unknown>): string | undefined {
  const messages = wire.messages as Array<Record<string, unknown>>;
  const injected = messages[messages.length - 1];
  const content = injected?.content as Array<Record<string, unknown>> | undefined;
  const block = content?.[0];
  if (!block) return undefined;
  const field = (block as { image_url?: unknown }).image_url;
  if (typeof field === "string") return field;
  if (field && typeof field === "object" && typeof (field as { url?: unknown }).url === "string") {
    return (field as { url: string }).url;
  }
  return undefined;
}

describe("fail-closed overlay: pass-2 image-gate backstop for downstream-injected images", () => {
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

  it("gates an unsupported-format image injected by a downstream hook after pass-1", async () => {
    // Real BMP magic bytes ("BM") plus a distinctive marker so the raw payload is
    // uniquely identifiable on the wire. BMP is outside the accepted PNG/JPEG/
    // GIF/WebP set, so the closed-set magic-byte gate must replace it.
    const bmpBytes = Buffer.concat([BMP_HEADER, Buffer.from("KIMI-BACKSTOP-BMP-MARKER")]);
    const bmpDataUrl = toDataUrl("image/bmp", new Uint8Array(bmpBytes));

    const wire = await captureWireAfterInjection(overrideModel, {
      type: "image_url",
      image_url: { url: bmpDataUrl },
    });

    const serialized = JSON.stringify(wire);
    assert.ok(
      !serialized.includes(bmpDataUrl),
      "the raw BMP data URL must not reach the wire — pass-2 gate replaces it",
    );
    assert.ok(
      serialized.includes("Image omitted"),
      "pass-2 must replace the unsupported image with the omission notice",
    );
  });

  it("compresses an oversized supported image injected by a downstream hook after pass-1", async () => {
    // A real PNG whose longest edge (2400) exceeds the default max_edge_px (2000),
    // so the compression backstop must resize + re-encode it. It stays well under
    // the 1 MB inline upload threshold, so uploadKimiFile returns null WITHOUT a
    // network POST (note: uploadKimiFile uses the GLOBAL fetch, not options.fetch,
    // so an above-threshold image would escape the stub and hit the network — we
    // deliberately test the compression backstop, not the upload path).
    const bigPng = await makeImage(2400, 8, "image/png");
    const bigPngDataUrl = toDataUrl("image/png", bigPng);

    const wire = await captureWireAfterInjection(overrideModel, {
      type: "image_url",
      image_url: { url: bigPngDataUrl },
    });

    const wireUrl = injectedImageUrl(wire);
    assert.ok(wireUrl, "the injected image block must survive as an image on the wire");
    assert.ok(
      wireUrl.startsWith("data:image/"),
      "the compressed image stays inline (below the upload threshold)",
    );
    assert.notEqual(
      wireUrl,
      bigPngDataUrl,
      "the raw oversized bytes must not reach the wire — pass-2 compression fired",
    );
  });
});
