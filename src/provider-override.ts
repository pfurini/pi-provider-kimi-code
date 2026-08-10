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

  // A read that is entirely openai-completions models under PROVIDER_ID is
  // never a genuine native read: Pi's builtin kimi-coding models are all
  // anthropic-messages, so an all-OVERRIDE_KIMI_API list is definitionally this
  // package's own override clones reflected back by the composer (Pi's
  // provider-composer returns an extension's registered `models` array
  // verbatim). Two orderings reach here, both benign — never warn, never cache
  // clones as the native snapshot:
  //  - kimi-override, a SECOND session_start on a fresh KimiRuntimeState
  //    (nativeSnapshot still falsy) while a prior session_start's override
  //    registration is still installed in the shared modelRegistry (subagents,
  //    /reload, multi-session). That prior registration already serves the
  //    model, so there is nothing to re-capture or re-register — leaving
  //    nativeSnapshot falsy makes the immediately-following registerKimiProvider
  //    early-return without tearing it down (index.ts).
  //  - native, an override→native flip without /reload: our stale override
  //    registration is still installed and the immediately-following
  //    registerKimiProvider re-registers the native overlay. Surface one
  //    informative transition line (only when a prior nativeSnapshot proves a
  //    real flip, not the fresh-state override re-entry above).
  const readIsOverrideClones = nativeModels.every((model) => model.api === OVERRIDE_KIMI_API);
  if (readIsOverrideClones) {
    if (state.config.provider.mode !== "kimi-override" && state.nativeSnapshot !== undefined) {
      console.error(
        "[kimi-coding] provider mode changed to native; re-registering the native overlay " +
          "over the previous kimi-override registration",
      );
    }
    // Do NOT clear or overwrite state.nativeSnapshot here: a genuine snapshot
    // (if any) must survive for a later flip back to kimi-override, and a clones
    // read must never become the snapshot.
    return;
  }

  assertNativeKimiApiMatchesOverlay(nativeModels, NATIVE_KIMI_API);
  if (state.config.provider.mode === "kimi-override") state.nativeSnapshot = nativeModels;
}
