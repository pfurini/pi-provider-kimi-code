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
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { assertNativeKimiApiMatchesOverlay, buildOverrideModels } from "../src/models.ts";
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
  it("warns naming the model id and the mismatched api when one model diverges to a foreign api", () => {
    // A genuinely foreign api (neither the overlay's anthropic-messages nor our
    // own override transport openai-completions) is the real mismatch this
    // assert exists to catch.
    const models = [
      { id: "k3", api: "anthropic-messages" } as Model<Api>,
      { id: "k3-256k", api: "openai-responses" } as Model<Api>,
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
    assert.ok(warnings[0].includes("openai-responses"));
    assert.ok(warnings[0].includes("anthropic-messages"));
  });

  it("skips openai-completions models — under PROVIDER_ID they are our own override clones, not a foreign mismatch", () => {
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
    assert.equal(
      warnings.length,
      0,
      "our own override transport must never be flagged as a mismatch",
    );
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

function findModel(models: readonly Model<Api>[], id: string): Model<Api> {
  const model = models.find((m) => m.id === id);
  assert.ok(model, `expected model "${id}"`);
  return model;
}

function compat(model: Model<Api>): Record<string, unknown> {
  return (model.compat ?? {}) as Record<string, unknown>;
}

describe("buildOverrideModels (kimi-override mode, plan §6/§10)", () => {
  const nativeSnapshot = kimiCodingProvider().getModels();
  const reasoningMap = DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap;

  it("clones every native model onto openai-completions at /coding/v1 with deferredToolsMode:kimi, offline-safe", () => {
    const models = buildOverrideModels(nativeSnapshot, {}, reasoningMap);

    assert.deepEqual(models.map((m) => m.id).sort(), nativeSnapshot.map((m) => m.id).sort());
    for (const model of models) {
      assert.equal(model.api, "openai-completions");
      assert.ok(model.baseUrl.endsWith("/coding/v1"), `baseUrl ${model.baseUrl}`);
      assert.equal(compat(model).deferredToolsMode, "kimi");
    }

    const k3 = findModel(models, "k3");
    assert.equal(k3.contextWindow, 1048576);
    assert.equal(k3.maxTokens, 131072);
    assert.equal(compat(k3).allowEmptySignature, true);
    assert.equal(compat(k3).forceAdaptiveThinking, true);

    const k3256k = findModel(models, "k3-256k");
    assert.equal(k3256k.contextWindow, 262144);
    assert.equal(k3256k.maxTokens, 131072);
    assert.equal(compat(k3256k).forceAdaptiveThinking, true);
    assert.equal(compat(k3256k).allowEmptySignature, undefined);

    const standard = findModel(models, "kimi-for-coding");
    assert.equal(standard.maxTokens, 32768);
    assert.equal(compat(standard).allowEmptySignature, true);
    assert.equal(compat(standard).forceAdaptiveThinking, true);

    const highspeed = findModel(models, "kimi-for-coding-highspeed");
    assert.equal(highspeed.maxTokens, 32768);
    assert.equal(compat(highspeed).forceAdaptiveThinking, true);
    assert.equal(compat(highspeed).allowEmptySignature, undefined);
  });

  it("preserves native cost for every clone even when the catalog advertises a display name", () => {
    // Regression: applyKimiOAuthExtrasToModel derives cost from modelDisplay,
    // which would silently override the native price table (native wins,
    // §6) — buildOverrideModels must never touch cost.
    const nativeById = new Map(nativeSnapshot.map((m) => [m.id, m]));
    const models = buildOverrideModels(
      nativeSnapshot,
      {
        modelCatalogVersion: 1,
        modelCatalog: {
          k3: { wireModelId: "k3", modelDisplay: "K3" },
          "kimi-for-coding": { wireModelId: "kimi-for-coding", modelDisplay: "K2.7 Coding" },
        },
      },
      reasoningMap,
    );
    for (const model of models) {
      assert.deepEqual(model.cost, nativeById.get(model.id)?.cost, `cost diverged for ${model.id}`);
    }
  });

  it("offline start (no catalog) adds no thinking map to kimi-for-coding and preserves k3-256k's window/output", () => {
    const models = buildOverrideModels(nativeSnapshot, {}, reasoningMap);
    const standard = findModel(models, "kimi-for-coding");
    assert.equal(standard.thinkingLevelMap, undefined);
    const k3256k = findModel(models, "k3-256k");
    assert.equal(k3256k.contextWindow, 262144);
    assert.equal(k3256k.maxTokens, 131072);
  });

  it("thinking-map precedence: catalog wins over native absence when it advertises efforts", () => {
    const models = buildOverrideModels(
      nativeSnapshot,
      {
        modelCatalogVersion: 1,
        modelCatalog: {
          "kimi-for-coding": {
            wireModelId: "kimi-for-coding",
            supportsThinkingType: "both",
            supportEfforts: ["low", "high", "max"],
          },
        },
      },
      reasoningMap,
    );
    const standard = findModel(models, "kimi-for-coding");
    assert.ok(standard.thinkingLevelMap, "catalog-advertised efforts must produce a thinking map");
    assert.equal(standard.thinkingLevelMap?.low, "low");
  });

  it("thinking-map precedence: native wins when the catalog entry is silent on efforts (regression)", () => {
    // Regression: applyKimiOAuthExtrasToModel deletes thinkingLevelMap when
    // the catalog carries no supportEfforts — buildOverrideModels must never
    // strip a native map just because this credential's catalog entry didn't
    // advertise efforts for it.
    const models = buildOverrideModels(
      nativeSnapshot,
      {
        modelCatalogVersion: 1,
        modelCatalog: {
          k3: { wireModelId: "k3", modelDisplay: "K3" },
        },
      },
      reasoningMap,
    );
    const k3 = findModel(models, "k3");
    const nativeK3 = findModel(nativeSnapshot, "k3");
    assert.deepEqual(k3.thinkingLevelMap, nativeK3.thinkingLevelMap);
  });

  it("excludes a catalog model with no native baseline, warning with its id", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let models: Model<Api>[];
    try {
      models = buildOverrideModels(
        nativeSnapshot,
        {
          modelCatalogVersion: 1,
          modelCatalog: {
            "kimi-experimental": {
              wireModelId: "kimi-experimental",
              modelDisplay: "Experimental",
            },
          },
        },
        reasoningMap,
      );
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(!models.some((m) => m.id === "kimi-experimental"));
    assert.ok(warnings.some((w) => w.includes("kimi-experimental")));
  });

  it("excludes a native model whose catalog entry advertises a conflicting protocol, warning with its id", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let models: Model<Api>[];
    try {
      models = buildOverrideModels(
        nativeSnapshot,
        {
          modelCatalogVersion: 1,
          modelCatalog: {
            k3: { wireModelId: "k3", protocol: "anthropic" },
          },
        },
        reasoningMap,
      );
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(
      !models.some((m) => m.id === "k3"),
      "conflicting-protocol model must not be registered",
    );
    assert.ok(warnings.some((w) => w.includes("k3")));
    assert.equal(models.length, nativeSnapshot.length - 1);
  });
});
