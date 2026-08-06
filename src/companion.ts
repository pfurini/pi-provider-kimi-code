// Native companion mode (default): a minimal overlay carrying only `api` +
// `streamSimple` — no models, oauth, apiKey, or baseUrl. Pi's builtin
// kimi-coding provider keeps its own models, auth, base URL, headers, and
// compat untouched (§4.2: an extension omitting oauth/apiKey inherits native
// auth; passing either would replace it — E1). The composer passes native
// models through field-for-field, and streamSimpleKimi dispatches on each
// model's own canonical `api` (src/stream.ts), so this overlay never
// constructs or projects model metadata itself (WS-B item 1).

import type { Api, Model } from "@earendil-works/pi-ai";
import type { BeforeProviderRequestEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { NATIVE_KIMI_API, OVERRIDE_KIMI_API, PROVIDER_ID } from "./constants.ts";
import {
  type JsonRecord,
  type NormalizeKimiPayloadContext,
  isRecord,
  normalizeKimiPayload,
  resolveCacheRetention,
} from "./payload.ts";
import type { KimiRuntimeState } from "./runtime-state.ts";
import { buildKimiRequestModelConfig, createKimiStreamSimple } from "./stream.ts";

export function registerNativeKimiOverlay(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pi.registerProvider(PROVIDER_ID, {
    api: NATIVE_KIMI_API,
    streamSimple: createKimiStreamSimple(state),
  });
}

// Build the pure-normalize ctx for a request's model. The hook has no access to
// the caller's options (sessionId / reasoning), so it omits cacheKey and
// reasoning: prompt_cache_key injection respects any key the overlay already
// set, and the overlay's fail-closed second pass owns the reasoning-dependent
// thinking shape (see stream.ts). The api is derived from the request model's
// own canonical api, never a module-global protocol flag.
function buildNormalizeCtx(
  state: KimiRuntimeState,
  model: Model<Api>,
): NormalizeKimiPayloadContext {
  return {
    api: model.api === OVERRIDE_KIMI_API ? "openai-completions" : "anthropic-messages",
    schemaCache: state.schemaCache,
    cacheRetention: resolveCacheRetention(undefined),
    modelConfig: buildKimiRequestModelConfig(state.resolvedModel, model),
  };
}

// WS-E hook split: the before_provider_request hook delegates to the same pure,
// idempotent normalizeKimiPayload the overlay uses. Scoped on
// event.model.provider (the REQUEST's model, never ctx.model) so it fires for a
// bare Agent / subagent streaming a Kimi model through another session's
// pipeline, and stays inert for non-Kimi models (B3). Registered once per
// factory (mode-independent, provider-scoped).
export function registerKimiProviderHooks(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pi.on("before_provider_request", (event: BeforeProviderRequestEvent) => {
    if (event.model.provider !== PROVIDER_ID) return undefined;
    if (!isRecord(event.payload)) return undefined;
    return normalizeKimiPayload(event.payload as JsonRecord, buildNormalizeCtx(state, event.model));
  });
}
