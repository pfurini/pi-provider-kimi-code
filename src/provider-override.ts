// kimi-override mode (explicit, D3) and its startup snapshot/assert lifecycle.
// Kept out of the facade so the native and override registration paths live in
// their own modules (§9 file map).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { NATIVE_KIMI_API, OVERRIDE_KIMI_API, PROVIDER_ID, getDefaultBaseUrl } from "./constants.ts";
import { createKimiRefreshModels } from "./catalog.ts";
import { assertNativeKimiApiMatchesOverlay, buildOverrideModels } from "./models.ts";
import type { KimiRuntimeState } from "./runtime-state.ts";
import { createKimiStreamSimple } from "./stream.ts";

// kimi-override mode (explicit, D3 — never inferred from `protocol`): clone
// the cached native snapshot (R6) onto the single override transport
// (openai-completions at /coding/v1), overlaying only server-advertised
// catalog fields (src/models.ts buildOverrideModels). Still no oauth/apiKey
// (E1 — native auth is reused in both modes). A no-op before the first
// session_start has cached a snapshot (nothing to clone yet); harmless,
// since session_start always registers again once it has one (R6 comment on
// KimiRuntimeState.nativeSnapshot).
export function registerKimiOverrideProvider(pi: ExtensionAPI, state: KimiRuntimeState): void {
  if (!state.nativeSnapshot) return;
  pi.registerProvider(PROVIDER_ID, {
    api: OVERRIDE_KIMI_API,
    baseUrl: getDefaultBaseUrl(),
    streamSimple: createKimiStreamSimple(state),
    // Baseline before the first refresh; registerProvider auto-fires an
    // offline refresh (allowNetwork:false) which restores/overrides this via
    // refreshModels below (model-runtime.ts, plan §4.2).
    models: buildOverrideModels(
      state.nativeSnapshot,
      state.modelExtras,
      state.config.model.reasoningMap,
    ),
    // WS-C (plan PR 8): store-backed catalog refresh — see src/catalog.ts.
    refreshModels: createKimiRefreshModels(state),
  });
}

// Silent-inert guard (§4.2/§4.4, §10 I10), run once per session_start before
// (re-)registering: read the native models via the composed provider (native
// passthrough while no `models` overlay is registered) and warn on any
// model.api divergence from the overlay we are about to install. In
// kimi-override mode this doubles as the R6 snapshot capture — cache once,
// since a later read (after the override has registered) would return the
// override's own clones instead of native data.
export function captureNativeSnapshotAndAssert(
  ctx: ExtensionContext,
  state: KimiRuntimeState,
): void {
  if (state.config.provider.mode === "kimi-override" && state.nativeSnapshot) return;
  const nativeModels = ctx.modelRegistry?.getProvider(PROVIDER_ID)?.getModels();
  if (!nativeModels) return;

  // Override→native flip without /reload: session_start fires while our OWN
  // prior override registration (openai-completions clones) is still
  // installed, so this read returns our stale clones, not a genuine foreign
  // mismatch. The immediately-following registerKimiProvider call fixes the
  // wire, so the per-model "file an issue" alarm is a false positive here —
  // replace it with one informative mode-transition line. `nativeSnapshot`
  // being set in native mode is only possible after a prior override
  // session (it is written only in the branch below), so its presence is
  // the discriminator; every read model additionally carrying the override
  // api confirms these are our own clones and not a mix.
  const isStaleOverrideClones =
    state.config.provider.mode !== "kimi-override" &&
    state.nativeSnapshot !== undefined &&
    nativeModels.every((model) => model.api === OVERRIDE_KIMI_API);
  if (isStaleOverrideClones) {
    console.error(
      "[kimi-coding] provider mode changed to native; re-registering the native overlay " +
        "over the previous kimi-override registration",
    );
    // Do NOT clear state.nativeSnapshot here: it is required (not merely
    // harmless) for a later flip back to kimi-override — clearing it would
    // make that flip hit the "no cached snapshot, nothing to clone" early
    // return in registerKimiProvider and register nothing.
    return;
  }

  assertNativeKimiApiMatchesOverlay(nativeModels, NATIVE_KIMI_API);
  if (state.config.provider.mode === "kimi-override") state.nativeSnapshot = nativeModels;
}
