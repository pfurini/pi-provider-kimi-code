// Native companion mode (default): a minimal overlay carrying only `api` +
// `streamSimple` — no models, oauth, apiKey, or baseUrl. Pi's builtin
// kimi-coding provider keeps its own models, auth, base URL, headers, and
// compat untouched (§4.2: an extension omitting oauth/apiKey inherits native
// auth; passing either would replace it — E1). The composer passes native
// models through field-for-field, and streamSimpleKimi dispatches on each
// model's own canonical `api` (src/stream.ts), so this overlay never
// constructs or projects model metadata itself (WS-B item 1).

import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  BeforeProviderHeadersEvent,
  BeforeProviderRequestEvent,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

// ProviderHeaders (Record<string, string | null>, null = suppress) is not
// re-exported by pi-coding-agent; declare the shape the event carries locally.
type ProviderHeaders = Record<string, string | null>;

import { NATIVE_KIMI_API, OVERRIDE_KIMI_API, PROVIDER_ID } from "./constants.ts";
import { resolveKimiIdentityHeaders } from "./device.ts";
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
// factory (mode-independent, provider-scoped). Replacement contract (WS-E
// "return a new payload"): the handler returns a fresh payload and never mutates
// the caller's object.
export function registerKimiProviderHooks(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pi.on("before_provider_request", (event: BeforeProviderRequestEvent) => {
    if (event.model.provider !== PROVIDER_ID) return undefined;
    if (!isRecord(event.payload)) return undefined;
    // Deep-clone before normalizing: normalizeKimiPayload mutates in place and
    // some nested normalizers reach into message/tool objects, so a shallow copy
    // would leak nested mutation back into the runner's input. The fork threads
    // this return into currentPayload; the caller's payload stays untouched.
    const draft = structuredClone(event.payload) as JsonRecord;
    return normalizeKimiPayload(draft, buildNormalizeCtx(state, event.model));
  });

  // before_provider_headers: apply the mode's chat identity to the request
  // headers in place (the fork ignores the return value; null deletes a
  // header). Scoped on event.model.provider (B3). Applied without clobbering any
  // header the caller / pi-ai already set — including a deliberately-suppressed
  // null and any reserved auth / content-negotiation / X-Msh-* value — so this
  // matches the overlay's caller-wins precedence. The resolver already
  // reserved-filters custom headers, so nothing reserved can leak in here.
  pi.on("before_provider_headers", (event: BeforeProviderHeadersEvent) => {
    if (event.model.provider !== PROVIDER_ID) return;
    const identity = resolveKimiIdentityHeaders(state.config.provider.identityHeaders, "chat");
    applyIdentityHeaders(event.headers, identity);
  });
}

function applyIdentityHeaders(target: ProviderHeaders, identity: Record<string, string>): void {
  const present = new Set(Object.keys(target).map((name) => name.toLowerCase()));
  for (const [name, value] of Object.entries(identity)) {
    if (present.has(name.toLowerCase())) continue;
    target[name] = value;
  }
}
