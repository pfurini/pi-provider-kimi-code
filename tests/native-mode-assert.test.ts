/**
 * captureNativeSnapshotAndAssert must never emit the per-model "file an issue"
 * alarm for a read that is entirely this package's own override clones. Pi's
 * builtin kimi-coding models are all anthropic-messages and Pi's provider
 * composer returns an extension's registered `models` array verbatim, so an
 * all-openai-completions read under PROVIDER_ID is definitionally our own
 * clones, never a genuine foreign mismatch. Two orderings produce such a read,
 * both false alarms the suppression must swallow:
 *   - native mode, a flip from kimi-override back to native without /reload:
 *     capture runs BEFORE registerKimiProvider re-registers the native overlay
 *     while our stale override registration is still installed;
 *   - kimi-override mode, a SECOND session_start on a fresh KimiRuntimeState
 *     (nativeSnapshot still falsy) while a prior session_start's override
 *     registration is still installed in the shared modelRegistry (subagents,
 *     /reload, multi-session) — the observed `pi -p` symptom (four stderr
 *     warnings) reproduced via a subagent run.
 * A genuine foreign api mismatch (a native api that is neither the overlay's
 * nor our own override transport) must still warn.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { captureNativeSnapshotAndAssert } from "../src/provider-override.ts";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

const PROVIDER_ID = "kimi-coding";

const nativeSnapshot: readonly Model<Api>[] = [
  {
    id: "kimi-for-coding",
    name: "Kimi for Coding",
    api: "anthropic-messages",
    provider: PROVIDER_ID,
    baseUrl: "https://api.kimi.com/coding",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 262144,
  } as Model<Api>,
];

function fakeCtx(models: readonly Model<Api>[] | undefined): ExtensionContext {
  return {
    modelRegistry: {
      getProvider: (id: string) => {
        assert.equal(id, PROVIDER_ID);
        return models ? { getModels: () => models } : undefined;
      },
    },
  } as unknown as ExtensionContext;
}

function makeState(overrides: Partial<KimiRuntimeState>): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-native-assert",
    config: {
      ...DEFAULT_KIMI_CODE_CONFIG,
      provider: { mode: "native", identityHeaders: "native" },
    },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: true,
    ...overrides,
  };
}

function captureConsole() {
  const warnings: string[] = [];
  const errors: string[] = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  return {
    warnings,
    errors,
    restore: () => {
      console.warn = originalWarn;
      console.error = originalError;
    },
  };
}

describe("captureNativeSnapshotAndAssert — override→native flip false-alarm suppression", () => {
  it("Case A: stale override clones in native mode → no per-model warning, one informative mode-transition line", () => {
    const staleOverrideClones: readonly Model<Api>[] = nativeSnapshot.map((m) => ({
      ...m,
      api: "openai-completions",
    })) as Model<Api>[];
    const state = makeState({ nativeSnapshot });
    const ctx = fakeCtx(staleOverrideClones);
    const console_ = captureConsole();
    try {
      captureNativeSnapshotAndAssert(ctx, state);
    } finally {
      console_.restore();
    }

    assert.equal(console_.warnings.length, 0, "no 'file an issue' alarm on our own stale clones");
    assert.equal(console_.errors.length, 1);
    assert.match(console_.errors[0]!, /mode changed to native/);
  });

  it("Case B: genuine foreign api mismatch (no override history) still warns", () => {
    // A genuinely foreign api — neither the native overlay (anthropic-messages)
    // nor our own override transport (openai-completions). openai-completions is
    // no longer a valid foreign-mismatch fixture: under PROVIDER_ID it is
    // definitionally our own override clone, so the suppression treats it as
    // benign (Case D below). Only a truly third api exercises "a real
    // divergence still warns".
    const foreignMismatch: readonly Model<Api>[] = nativeSnapshot.map((m) => ({
      ...m,
      api: "openai-responses",
    })) as Model<Api>[];
    // No prior override session: nativeSnapshot was never populated.
    const state = makeState({ nativeSnapshot: undefined });
    const ctx = fakeCtx(foreignMismatch);
    const console_ = captureConsole();
    try {
      captureNativeSnapshotAndAssert(ctx, state);
    } finally {
      console_.restore();
    }

    assert.equal(console_.warnings.length, 1, "a genuine foreign mismatch must still warn");
    assert.ok(console_.warnings[0]!.includes(nativeSnapshot[0]!.id));
    assert.equal(console_.errors.length, 0, "no false mode-transition line for a genuine mismatch");
  });

  it("Case C: normal native mode, no override history, matching api → no warnings at all", () => {
    const state = makeState({ nativeSnapshot: undefined });
    const ctx = fakeCtx(nativeSnapshot);
    const console_ = captureConsole();
    try {
      captureNativeSnapshotAndAssert(ctx, state);
    } finally {
      console_.restore();
    }

    assert.equal(console_.warnings.length, 0);
    assert.equal(console_.errors.length, 0);
  });

  it("Case D: kimi-override second capture reads our own clones on a fresh state → silent, snapshot unpolluted", () => {
    // The reproduced `pi -p` symptom: a subagent (or /reload) runs a second
    // session_start on a fresh KimiRuntimeState (nativeSnapshot still falsy)
    // while the parent's override registration (openai-completions clones) is
    // still installed in the shared modelRegistry, so this read returns clones.
    const overrideClones: readonly Model<Api>[] = nativeSnapshot.map((m) => ({
      ...m,
      api: "openai-completions",
    })) as Model<Api>[];
    const state = makeState({
      config: {
        ...DEFAULT_KIMI_CODE_CONFIG,
        provider: { mode: "kimi-override", identityHeaders: "native" },
      },
      nativeSnapshot: undefined,
    });
    const ctx = fakeCtx(overrideClones);
    const console_ = captureConsole();
    try {
      captureNativeSnapshotAndAssert(ctx, state);
    } finally {
      console_.restore();
    }

    assert.equal(console_.warnings.length, 0, "no api-mismatch alarm on our own clones");
    assert.equal(console_.errors.length, 0, "no mode-transition line for the override re-entry");
    assert.equal(
      state.nativeSnapshot,
      undefined,
      "clones must never be cached as the native snapshot",
    );
  });

  it("Case E: kimi-override first capture reads native → caches an anthropic-messages snapshot, no warnings", () => {
    const state = makeState({
      config: {
        ...DEFAULT_KIMI_CODE_CONFIG,
        provider: { mode: "kimi-override", identityHeaders: "native" },
      },
      nativeSnapshot: undefined,
    });
    const ctx = fakeCtx(nativeSnapshot);
    const console_ = captureConsole();
    try {
      captureNativeSnapshotAndAssert(ctx, state);
    } finally {
      console_.restore();
    }

    assert.equal(console_.warnings.length, 0);
    assert.equal(console_.errors.length, 0);
    assert.deepEqual(
      state.nativeSnapshot,
      nativeSnapshot,
      "a native read must populate the snapshot",
    );
    assert.ok(
      state.nativeSnapshot!.every((m) => m.api === "anthropic-messages"),
      "the cached snapshot is native, never clones",
    );
  });
});
