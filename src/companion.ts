// Native companion mode (default): a minimal overlay carrying only `api` +
// `streamSimple` — no models, oauth, apiKey, or baseUrl. Pi's builtin
// kimi-coding provider keeps its own models, auth, base URL, headers, and
// compat untouched (§4.2: an extension omitting oauth/apiKey inherits native
// auth; passing either would replace it — E1). The composer passes native
// models through field-for-field, and streamSimpleKimi dispatches on each
// model's own canonical `api` (src/stream.ts), so this overlay never
// constructs or projects model metadata itself (WS-B item 1).

import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import type {
  BeforeProviderHeadersEvent,
  BeforeProviderRequestEvent,
  ContextEvent,
  ExtensionAPI,
  InputEvent,
  InputEventResult,
} from "@earendil-works/pi-coding-agent";

// ProviderHeaders (Record<string, string | null>, null = suppress) is not
// re-exported by pi-coding-agent; declare the shape the event carries locally.
type ProviderHeaders = Record<string, string | null>;

import { NATIVE_KIMI_API, OVERRIDE_KIMI_API, PROVIDER_ID } from "./constants.ts";
import { resolveKimiIdentityHeaders } from "./device.ts";
import { sanitizeContextImages, sanitizeInputImages } from "./image-ingest.ts";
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
    reasoningKey: state.reasoningKey,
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

// Early image-ingestion layers (D7 §4.5). `input` gates + compresses a user's
// attached images before the agent processes them; `context` sanitizes images
// already in history before each LLM call. Both are scoped on ctx.model.provider
// — unlike the provider hooks (B3, scoped on the REQUEST's event.model), these
// events carry no request model and are session-scoped, so ctx.model (the
// session's selected model) is the correct, non-B3-violating discriminator: a
// non-Kimi session is left untouched. These are the EARLY layers; the overlay's
// gate (payload.ts) remains the fail-closed owner that guarantees wire-safety
// even when these do not run (compaction, bare-Agent callers). Stored history is
// never rewritten in place — the context handler returns a fresh message array.
export function registerKimiImageIngestion(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pi.on("input", async (event: InputEvent, ctx): Promise<InputEventResult | undefined> => {
    if (ctx.model?.provider !== PROVIDER_ID) return undefined;
    const images = event.images;
    if (images === undefined || images.length === 0) return undefined;
    const {
      images: kept,
      notes,
      changed,
    } = await sanitizeInputImages(images, state.config.image.max_edge_px);
    if (!changed) return undefined;
    const text =
      notes.length > 0 ? [event.text, ...notes].filter(Boolean).join("\n\n") : event.text;
    return { action: "transform", text, images: kept as ImageContent[] };
  });

  pi.on("context", async (event: ContextEvent, ctx) => {
    if (ctx.model?.provider !== PROVIDER_ID) return undefined;
    const { messages, changed } = await sanitizeContextImages(
      event.messages,
      state.config.image.max_edge_px,
    );
    if (!changed) return undefined;
    return { messages };
  });
}
