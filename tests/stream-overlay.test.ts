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
import type { Model, Api, Provider } from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { assertNativeKimiApiMatchesOverlay } from "../src/models.ts";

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
    // otherwise unobservable.
    const nativeModels = kimiCodingProvider().getModels();
    const mismatched = nativeModels.map((m, i) =>
      i === 0 ? ({ ...m, api: "openai-completions" } as Model<Api>) : m,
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
