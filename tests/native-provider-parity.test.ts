/**
 * WS-A/WS-B native companion registration (plan §10): a real ModelRuntime
 * snapshot of Pi's builtin kimi-coding models, registering the minimal
 * overlay ({api, streamSimple}, no models/oauth/apiKey/baseUrl), field-for-
 * field parity while it is active, and exact restoration on unregister.
 *
 * Also covers the api-mismatch startup assertion (§4.2/§4.4, §10 I10): a
 * mismatch between a native model's api and the overlay's api would make the
 * overlay silently inert, so the package must warn (never throw — E8).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { assertNativeKimiApiMatchesOverlay } from "../src/models.ts";
import { streamSimpleKimi } from "../src/stream.ts";

const shape = (m: Model<Api>) => ({
  id: m.id,
  api: m.api,
  ctx: m.contextWindow,
  max: m.maxTokens,
  compat: JSON.stringify(m.compat),
  tlm: m.thinkingLevelMap ? JSON.stringify(m.thinkingLevelMap) : undefined,
  cost: JSON.stringify(m.cost),
  ua: m.headers?.["User-Agent"],
  baseUrl: m.baseUrl,
});

let authDir: string;

before(() => {
  authDir = mkdtempSync(join(tmpdir(), "kimi-native-parity-auth-"));
});

after(() => {
  rmSync(authDir, { recursive: true, force: true });
});

describe("native companion registration: real ModelRuntime parity", () => {
  it("registers with deep parity and restores exact native state on unregister", async () => {
    const rt = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(authDir, "auth.json"),
    });

    const nativeShape = rt.getProvider("kimi-coding")?.getModels().map(shape);
    assert.ok(nativeShape && nativeShape.length > 0, "expected native kimi-coding models");

    rt.registerProvider("kimi-coding", {
      api: "anthropic-messages",
      streamSimple: streamSimpleKimi,
    });
    const composedShape = rt.getProvider("kimi-coding")?.getModels().map(shape);
    assert.deepEqual(composedShape, nativeShape, "overlay registration must not diverge metadata");

    rt.unregisterProvider("kimi-coding");
    const restoredShape = rt.getProvider("kimi-coding")?.getModels().map(shape);
    assert.deepEqual(restoredShape, nativeShape, "unregister must restore exact native state");
  });
});

describe("assertNativeKimiApiMatchesOverlay", () => {
  it("warns naming the model id and the mismatched api when one model diverges", () => {
    const models = [
      { id: "k3", api: "anthropic-messages" } as Model<Api>,
      { id: "k3-256k", api: "openai-completions" } as Model<Api>,
    ];
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      assertNativeKimiApiMatchesOverlay(models, "anthropic-messages");
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes("k3-256k"));
    assert.ok(warnings[0].includes("openai-completions"));
    assert.ok(warnings[0].includes("anthropic-messages"));
  });

  it("stays silent when every native model matches the overlay api", () => {
    const models = [
      { id: "k3", api: "anthropic-messages" } as Model<Api>,
      { id: "kimi-for-coding", api: "anthropic-messages" } as Model<Api>,
    ];
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      assertNativeKimiApiMatchesOverlay(models, "anthropic-messages");
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 0);
  });
});
