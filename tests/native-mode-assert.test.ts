/**
 * deep-review correctness-failclosed (src/provider-override.ts:52) + PR-2
 * review note (index.ts:455 area): on a flip from kimi-override back to
 * native without /reload, session_start's captureNativeSnapshotAndAssert
 * runs BEFORE registerKimiProvider re-registers the native overlay, while
 * our stale override registration (openai-completions clones) is still
 * installed. Reading `ctx.modelRegistry.getProvider(PROVIDER_ID).getModels()`
 * at that moment returns our own override clones, not genuinely foreign
 * models, so assertNativeKimiApiMatchesOverlay's per-model "file an issue"
 * warning is a false alarm — the following registerKimiProvider call fixes
 * the wire immediately after. This pins the suppression: it must fire only
 * for our own stale clones, never for a genuine foreign api mismatch.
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
    const foreignMismatch: readonly Model<Api>[] = nativeSnapshot.map((m) => ({
      ...m,
      api: "openai-completions",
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
});
