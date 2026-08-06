/**
 * Bidirectional upgrade/rollback characterization (plan §10, WS-I / PR 9).
 * This suite pins guarantees ALREADY LANDED by PRs 2-8 — it should pass on
 * first correct authoring. If an assertion here ever fails, that is a
 * finding against the prior PR's surface, not something to patch here
 * (sub-plan §3).
 *
 * Four groups:
 *   1. Old sessions resolve under native mode (0.6.x-artifact scenario).
 *   2. 0.6.x credential extras (no/mismatched modelCatalogVersion) ignored.
 *   3. Rollback to 0.6.x is safe: shared Pi-owned state stays native-shaped.
 *   4. Migration notices (protocol / kimi_datasource) fire exactly once.
 *
 * Deliberately disjoint from (references, does not duplicate):
 *   - tests/agent-fallback.test.ts "session-resume model reuse" — that pins
 *     the *canonical-api resume* path; group 1 here pins the *legacy-
 *     artifact-overwrite* angle (a stored 0.6.x custom api is discarded).
 *   - tests/catalog-refresh.test.ts "store-shape invariant" — that owns the
 *     exhaustive persist-shape assertion; group 3 here adds only the
 *     rollback-specific modelCatalogVersion round-trip stamp (R2).
 *   - tests/config.test.ts "legacy protocol migration" and
 *     tests/datasource-removed.test.ts — those own the exhaustive
 *     once-notice coverage; group 4 here asserts only the upgrade-path
 *     invariant, framed as this suite's own scenario (R2).
 *
 * Group 4's it()s must be the FIRST in this file to touch `protocol` /
 * `tools.kimi_datasource` — the dedupe flags in src/config.ts are
 * process-global per key, and `node --test` runs each file in its own
 * subprocess (isolated from config.test.ts / datasource-removed.test.ts),
 * but NOT from later it()s in this same file. No other test in this file
 * calls loadKimiCodeConfig, so ordering only matters within group 4 itself.
 * Within group 4, the "no warning" it() touches neither `protocol` nor
 * `tools.kimi_datasource`, but it must still run FIRST: its assertion of
 * zero warnings would be vacuous once the other two it()s have already
 * set those keys' process-global dedupe flags (a spurious warn on either
 * of THEIR keys would be silently suppressed by then).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { Credential, ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { createKimiRefreshModels, storedModelsToExtras } from "../src/catalog.ts";
import {
  DEFAULT_KIMI_CODE_CONFIG,
  getGlobalKimiCodeConfigPath,
  loadKimiCodeConfig,
} from "../src/config.ts";
import { NATIVE_KIMI_API, getDefaultBaseUrl } from "../src/constants.ts";
import {
  KIMI_MODEL_CATALOG_VERSION,
  buildOverrideModels,
  getKimiModelMetadata,
} from "../src/models.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";
import { streamSimpleKimi } from "../src/stream.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

// =============================================================================
// Group 4 FIRST — process-global migration-notice dedupe (see file doc above)
// =============================================================================

describe("migration notices shown once, upgrade-path framing (plan §10 group 4, R2)", () => {
  it("missing provider.mode entirely (0.6.x never had the key): defaults to native, no warning", () => {
    // Not a warned migration — a 0.6.x config simply predates provider.mode,
    // and the schema's own default (WS-H) handles it silently. Included here
    // to keep the upgrade-path story complete: the *warned* migrations below
    // are the exception, not the norm. Runs FIRST in this describe block (see
    // file doc comment) so the zero-warnings assertion is not masked by the
    // `protocol` / `tools.kimi_datasource` dedupe flags the other two it()s set.
    const cwd = tempDir("kimi-upgrade-mode-cwd");
    const home = tempDir("kimi-upgrade-mode-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { uploads: { thresholdBytes: 2048 } });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let loaded: ReturnType<typeof loadKimiCodeConfig>;
    try {
      loaded = loadKimiCodeConfig({ cwd, home, env: {} });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(loaded.provider.mode, "native");
    assert.equal(
      warnings.length,
      0,
      "no migration notice fires for a config that never had the key",
    );
  });

  it("a config file carrying `protocol` (0.6.x shape): warns once naming provider.mode, key dropped", () => {
    const cwd = tempDir("kimi-upgrade-protocol-cwd");
    const home = tempDir("kimi-upgrade-protocol-home");
    // Simulates a 0.6.x home config surviving the 0.7.0 upgrade untouched —
    // the user never edited it, so `protocol` is still there.
    writeJson(getGlobalKimiCodeConfigPath(home), { protocol: "openai" });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let loaded: ReturnType<typeof loadKimiCodeConfig>;
    try {
      loaded = loadKimiCodeConfig({ cwd, home, env: {} });
      // Re-loading (e.g. a config reload during the same process) with the
      // key still present must stay silent — this is the upgrade-path
      // invariant: the notice documents the migration once, it does not
      // spam on every reload of an unedited legacy file.
      loadKimiCodeConfig({ cwd, home, env: {} });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(
      Object.hasOwn(loaded, "protocol"),
      false,
      "the legacy key must not survive into the loaded config",
    );
    assert.equal(warnings.length, 1, "the notice fires exactly once across two loads");
    assert.match(warnings[0]!, /provider\.mode/);
  });

  it("a config file carrying `tools.kimi_datasource` (0.6.x shape): warns once pointing at the MCP plugin, key dropped", () => {
    const cwd = tempDir("kimi-upgrade-datasource-cwd");
    const home = tempDir("kimi-upgrade-datasource-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      tools: { kimi_datasource: { enabled: true, default_collapsed: false } },
    });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let loaded: ReturnType<typeof loadKimiCodeConfig>;
    try {
      loaded = loadKimiCodeConfig({ cwd, home, env: {} });
      loadKimiCodeConfig({ cwd, home, env: {} });
    } finally {
      console.warn = originalWarn;
    }

    assert.deepEqual(Object.keys(loaded.tools).sort(), ["moonshot_fetch", "moonshot_search"]);
    assert.equal(warnings.length, 1, "the notice fires exactly once across two loads");
    assert.match(warnings[0]!, /MCP/i);
  });
});

// =============================================================================
// Group 1 — old sessions resolve under native mode (0.6.x-artifact scenario)
// =============================================================================

describe("old sessions resolve under native mode (plan §10 group 1)", () => {
  it("every native kimi-coding model resolves with its canonical api, never a kimi-* one", async () => {
    const authDir = tempDir("kimi-upgrade-rollback-auth");
    try {
      const rt = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
      });
      rt.registerProvider("kimi-coding", {
        api: "anthropic-messages",
        streamSimple: streamSimpleKimi,
      });

      const models = rt.getProvider("kimi-coding")?.getModels() ?? [];
      assert.ok(
        models.length > 0,
        "expected the native kimi-coding provider to publish at least one model (guards against a vacuous pass)",
      );
      for (const model of models) {
        assert.ok(
          !String(model.api).startsWith("kimi-"),
          `unexpected custom api on native model "${model.id}": ${model.api}`,
        );
      }

      for (const id of ["k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"]) {
        const resolved = rt.getModel("kimi-coding", id);
        assert.ok(resolved, `expected native model "${id}" to resolve`);
        assert.equal(
          resolved.api,
          "anthropic-messages",
          `model "${id}" must resolve to the canonical api`,
        );
      }
    } finally {
      rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("a stale 0.6.x session record's custom api is discarded on resolve (provider+id, not the stored api, dispatches)", async () => {
    // Rationale: a 0.6.x session persisted a model reference carrying that
    // era's custom api id (e.g. "kimi-openai-completions" / "kimi-anthropic-
    // messages"). The fork resolves the session's current model with
    // this._modelRuntime.getModel(currentModel.provider, currentModel.id)
    // (.pi-fork/checkout/packages/coding-agent/src/core/agent-session.ts:2470)
    // — getModel takes no api argument at all, so the stored api can never be
    // authoritative for dispatch; only (provider, id) matter. Distinct from
    // tests/agent-fallback.test.ts "session-resume model reuse", which pins
    // the canonical-api *resume* path (a fresh session storing the current
    // canonical api and reading it back unchanged) rather than this
    // legacy-artifact-overwrite angle (an old, now-wrong stored api).
    const authDir = tempDir("kimi-upgrade-rollback-stale-auth");
    try {
      const rt = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
      });
      rt.registerProvider("kimi-coding", {
        api: "anthropic-messages",
        streamSimple: streamSimpleKimi,
      });

      const staleSessionRecord = {
        provider: "kimi-coding",
        id: "k3",
        api: "kimi-anthropic-messages",
      };
      const resolved = rt.getModel(staleSessionRecord.provider, staleSessionRecord.id);

      assert.ok(resolved, "expected the persisted session's model id to still resolve");
      assert.notEqual(
        resolved.api,
        staleSessionRecord.api,
        "the stored 0.6.x custom api must not survive into the resolved model",
      );
      assert.equal(
        resolved.api,
        "anthropic-messages",
        "resolution must use the current canonical api",
      );
    } finally {
      rmSync(authDir, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// Group 2 — 0.6.x credential extras (no/mismatched modelCatalogVersion) ignored
// =============================================================================

describe("0.6.x credential extras ignored (plan §10 group 2)", () => {
  const nativeSnapshot: readonly Model<Api>[] = kimiCodingProvider().getModels();
  const reasoningMap = DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap;

  const shape = (m: Model<Api>) => ({
    id: m.id,
    api: m.api,
    ctx: m.contextWindow,
    max: m.maxTokens,
    name: m.name,
    compat: JSON.stringify(m.compat),
    tlm: m.thinkingLevelMap ? JSON.stringify(m.thinkingLevelMap) : undefined,
    cost: JSON.stringify(m.cost),
    baseUrl: m.baseUrl,
  });

  it("modelCatalog present but modelCatalogVersion absent: output equals the pure native clone", () => {
    const legacyExtras = {
      modelCatalog: {
        k3: { wireModelId: "k3", modelDisplay: "K3 (0.6.x cached)", contextLength: 1 },
      },
      // modelCatalogVersion intentionally absent — the 0.6.x credential shape.
    };
    const withLegacyExtras = buildOverrideModels(nativeSnapshot, legacyExtras, reasoningMap);
    const pureNative = buildOverrideModels(nativeSnapshot, {}, reasoningMap);

    assert.deepEqual(withLegacyExtras.map(shape), pureNative.map(shape));
  });

  it("modelCatalogVersion present but mismatched (0): output equals the pure native clone", () => {
    const legacyExtras = {
      modelCatalogVersion: 0,
      modelCatalog: {
        k3: { wireModelId: "k3", modelDisplay: "K3 (stale version tag)", contextLength: 1 },
      },
    };
    const withMismatchedVersion = buildOverrideModels(nativeSnapshot, legacyExtras, reasoningMap);
    const pureNative = buildOverrideModels(nativeSnapshot, {}, reasoningMap);

    assert.deepEqual(withMismatchedVersion.map(shape), pureNative.map(shape));
  });

  it("getKimiModelMetadata itself is not version-gated — the protection lives in buildOverrideModels' own gate", () => {
    // src/models.ts:180-184 returns extras.modelCatalog?.[modelId] with no
    // version check at all; the gate is only in buildOverrideModels
    // (src/models.ts:375, `extras.modelCatalogVersion === KIMI_MODEL_CATALOG_VERSION`).
    // Documented here so the two assertions above are read as characterizing
    // buildOverrideModels specifically, not "legacy extras are ignored
    // everywhere" — a caller reading getKimiModelMetadata directly still sees
    // the legacy entry.
    const legacyExtras = {
      modelCatalog: { k3: { wireModelId: "k3", modelDisplay: "K3 Legacy" } },
    };
    assert.deepEqual(getKimiModelMetadata(legacyExtras, "k3"), {
      wireModelId: "k3",
      modelDisplay: "K3 Legacy",
    });
  });
});

// =============================================================================
// Group 3 — rollback to 0.6.x safe: shared Pi-owned state stays native-shaped
// =============================================================================

describe("rollback to 0.6.x safe: shared Pi-owned state (plan §10 group 3, R1/R2)", () => {
  function makeState(): KimiRuntimeState {
    const config = DEFAULT_KIMI_CODE_CONFIG;
    return {
      cwd: "/tmp/kimi-upgrade-rollback",
      config,
      resolvedModel: { ...config.model },
      modelExtras: {},
      projectTrusted: false,
      uploadCache: new Map(),
      schemaCache: createToolSchemaCache(),
      registersProvider: true,
      nativeSnapshot: kimiCodingProvider().getModels(),
      catalogSource: "native",
    };
  }

  it("one online catalog refresh persists native-api models only, and the persisted set round-trips a modelCatalogVersion stamp", async () => {
    // The exhaustive persist-shape invariant ("every persisted model is
    // native-api, no override baseUrl") is already pinned by
    // tests/catalog-refresh.test.ts "storedModelsToExtras — persist ⇄
    // restore round-trip / store-shape invariant" (R2) — this test keeps a
    // one-line reference assertion of that same guarantee, framed as the
    // rollback scenario, and adds the genuinely new angle: the
    // modelCatalogVersion stamp storedModelsToExtras writes, which is what
    // lets a *re-upgraded* 0.7.0 read the rolled-back-then-cached data as
    // current rather than legacy/ignored (ties directly to group 2 above).
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    const originalFetch = globalThis.fetch;
    let persisted: ModelsStoreEntry | undefined;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "kimi-for-coding", display_name: "Live", context_length: 999999 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      const credential: Credential = {
        type: "oauth",
        access: "tok-1",
        refresh: "r-1",
        expires: Date.now() + 1e6,
      } as Credential;
      const context: RefreshModelsContext = {
        credential,
        stored: undefined,
        async publish(publication) {
          if (publication.persist) persisted = publication.persist;
          publication.update?.();
          return true;
        },
        allowNetwork: true,
        force: true,
        signal: new AbortController().signal,
      };
      await refreshModels(context);
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.ok(persisted, "expected a persist call from the online refresh");
    assert.ok(persisted!.models.length > 0);
    for (const model of persisted!.models) {
      assert.equal(
        model.api,
        NATIVE_KIMI_API,
        "rollback safety: only native-api models are ever persisted into the shared store",
      );
      assert.notEqual(
        (model as unknown as { baseUrl?: string }).baseUrl,
        getDefaultBaseUrl(),
        "rollback safety: no override baseUrl is ever persisted into the shared store",
      );
    }

    const restoredExtras = storedModelsToExtras(persisted!.models);
    assert.equal(
      restoredExtras.modelCatalogVersion,
      KIMI_MODEL_CATALOG_VERSION,
      "the restored extras must stamp the current modelCatalogVersion for a later 0.7.0 read to trust the cache",
    );
  });
});
