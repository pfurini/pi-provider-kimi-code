// Stream wrapper + empty-response filter. Reads every side-effect source
// (process.env, options, apiKey) at the top and hands a plain
// KimiPayloadContext to applyKimiPayloadMutations. The actual logic lives in
// the pure units in payload.ts; this file just wires SDK streaming + filter +
// error fallback together.

import type {
  Api,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import * as piAi from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

type KimiStreamSimple = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

// pi 0.80.8 unexported the global streamSimple* functions. Depending on how
// this module is loaded, the pi-ai root now offers one of three shapes:
//   - pi extension loader (jiti/Bun): root aliases to the compat entrypoint,
//     which exposes lazy per-API factories (anthropicMessagesApi et al.)
//   - pi <=0.79: root only has the legacy streamSimple* globals
//   - plain Node with pi-ai >=0.80.8 (tests, SDK use): root has neither, but
//     lazyApi + a dynamic subpath import reaches the same implementation
// Detect whichever shape is present so the extension loads in all three.
const piAiRuntime = piAi as unknown as {
  anthropicMessagesApi?: () => { streamSimple: KimiStreamSimple };
  openAICompletionsApi?: () => { streamSimple: KimiStreamSimple };
  streamSimpleAnthropic?: KimiStreamSimple;
  streamSimpleOpenAICompletions?: KimiStreamSimple;
  lazyApi?: (load: () => Promise<object>) => { streamSimple: KimiStreamSimple };
};

// The ./api/* subpath exports only exist on pi-ai >=0.80.8, so a literal
// specifier would fail type resolution against older pi-ai. Computed
// specifiers keep the imports invisible to TypeScript; they are only ever
// evaluated in plain-Node environments where the subpaths do resolve.
const anthropicMessagesModule = "@earendil-works/pi-ai/api/anthropic-messages";
const openAICompletionsModule = "@earendil-works/pi-ai/api/openai-completions";

const streamSimpleAnthropic: KimiStreamSimple =
  piAiRuntime.anthropicMessagesApi?.().streamSimple ??
  piAiRuntime.streamSimpleAnthropic ??
  piAiRuntime.lazyApi?.(() => import(anthropicMessagesModule)).streamSimple!;
const streamSimpleOpenAICompletions: KimiStreamSimple =
  piAiRuntime.openAICompletionsApi?.().streamSimple ??
  piAiRuntime.streamSimpleOpenAICompletions ??
  piAiRuntime.lazyApi?.(() => import(openAICompletionsModule)).streamSimple!;
import {
  KIMI_LOGIN_REQUIRED_MESSAGE,
  forceRefreshKimiAuth,
  isKimiAuthErrorMessage,
  stripBearer,
} from "./auth.ts";
import { DEFAULT_KIMI_CODE_CONFIG, type KimiResolvedModelConfig } from "./config.ts";

import { NATIVE_KIMI_API, OVERRIDE_KIMI_API } from "./constants.ts";
import { resolveKimiIdentityHeaders } from "./device.ts";
import type { IdentityMode } from "./identity-modes.ts";
import {
  type JsonRecord,
  type KimiPayloadContext,
  type Uploader,
  applyKimiPayloadMutations,
  isRecord,
  resolveCacheRetention,
  uploadKimiFile,
} from "./payload.ts";
import { KNOWN_REASONING_KEYS, type KimiRuntimeState } from "./runtime-state.ts";
import { createToolSchemaCache } from "./tool-schema.ts";

// =============================================================================
// Event stream filter: suppress Kimi "(Empty response: ...)" text blocks
// =============================================================================
// The Kimi API wraps thinking-only responses (no text content) into a text
// block like: (Empty response: {'content': [{'type': 'thinking', ...}]}).
// This leaks internal state to the user. We buffer text_start/text_delta
// events and drop the whole block if text_end starts with the marker.
// Pure async generator — no closure dependencies, testable with synthetic
// event arrays.

const EMPTY_RESPONSE_PREFIX = "(Empty response:";

export async function* filterEmptyResponseStream(
  upstream: AsyncIterable<AssistantMessageEvent>,
): AsyncIterable<AssistantMessageEvent> {
  const suppressedIndices = new Set<number>();
  let textBuffer: AssistantMessageEvent[] = [];
  let bufferedText = "";
  let bufferingIndex: number | null = null;

  const suppressBufferedTextBlock = (): void => {
    if (bufferingIndex !== null) suppressedIndices.add(bufferingIndex);
    textBuffer = [];
    bufferedText = "";
    bufferingIndex = null;
  };

  const flushBufferedTextBlock = async function* (): AsyncIterable<AssistantMessageEvent> {
    for (const buffered of textBuffer) yield buffered;
    textBuffer = [];
    bufferedText = "";
    bufferingIndex = null;
  };

  for await (const event of upstream) {
    // Start buffering only long enough to decide whether this text block is
    // Kimi's synthetic "(Empty response: ...)" wrapper. Normal text is flushed
    // as soon as it diverges from the marker so output still streams.
    if (event.type === "text_start") {
      bufferingIndex = event.contentIndex;
      textBuffer = [event];
      bufferedText = "";
      continue;
    }

    if (
      bufferingIndex !== null &&
      "contentIndex" in event &&
      event.contentIndex === bufferingIndex
    ) {
      if (event.type === "text_delta") {
        bufferedText += event.delta;
        textBuffer.push(event);
        if (bufferedText.startsWith(EMPTY_RESPONSE_PREFIX)) {
          suppressBufferedTextBlock();
          continue;
        }
        if (EMPTY_RESPONSE_PREFIX.startsWith(bufferedText)) {
          continue;
        }
        yield* flushBufferedTextBlock();
        continue;
      }
      if (event.type === "text_end") {
        if (event.content.startsWith(EMPTY_RESPONSE_PREFIX)) {
          // Suppress entire text block. Do NOT splice the message content
          // array: it is a shared reference into session state, and mutating
          // it would shift subsequent contentIndex values, corrupting the
          // stream.
          suppressBufferedTextBlock();
        } else {
          yield* flushBufferedTextBlock();
          yield event;
        }
        continue;
      }
    }

    // Skip any event targeting an already-suppressed content index.
    if ("contentIndex" in event && suppressedIndices.has(event.contentIndex)) {
      continue;
    }

    // Clean suppressed blocks out of the final message.
    if (event.type === "done" && suppressedIndices.size > 0) {
      event.message.content = event.message.content.filter(
        (block) =>
          !(
            block.type === "text" &&
            typeof block.text === "string" &&
            block.text.startsWith(EMPTY_RESPONSE_PREFIX)
          ),
      );
    }

    yield event;
  }

  if (bufferingIndex !== null) {
    yield* flushBufferedTextBlock();
  }
}

// =============================================================================
// Stream wrapper: orchestrates payload mutation + event filter
// =============================================================================

const KIMI_API_KEY_ENV_REFERENCES = new Set(["$KIMI_API_KEY", "${KIMI_API_KEY}"]);

// API-key users: Pi resolves the stored/env key and hands it in
// options.apiKey. OAuth users: Pi leaves options.apiKey empty and hands the
// bearer in options.headers.Authorization instead (§4.3) — the caller
// (streamSimpleKimi) falls back to stripBearer(options?.headers?.Authorization)
// for that case; this function only ever resolves the apiKey side. Bare
// pre-session callers with neither route through the fork's composed default
// stream function (WS-P), so there is no package-owned store fallback here
// (plan PR 3 removes it — Pi's own resolution is now the only source).
export function resolveKimiApiKey(apiKey: string | undefined): string {
  if (apiKey !== undefined && KIMI_API_KEY_ENV_REFERENCES.has(apiKey)) {
    return process.env.KIMI_API_KEY?.trim() || "";
  }
  return apiKey || process.env.KIMI_API_KEY || "";
}

// SimpleStreamOptions.headers is Record<string, string> on pi <=0.79 and
// ProviderHeaders (Record<string, string | null>, null = suppress the header
// when pi-ai assembles the request) on >=0.80.8. Accept and preserve both
// shapes; defined locally because ProviderHeaders is not exported on old pi.
type HeaderMap = Record<string, string | null>;

// pi-ai's ProviderResponse.headers is a plain Record; fetch Headers lowercases
// keys but an SDK-copied record may not. Read case-insensitively.
function readHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

// Resolve the request's model config: the factory's resolved coding-model
// config overlaid with the per-request model's own fields (context/max/input/
// reasoning) and any discovered thinking capabilities riding on the model
// object. Shared by the stream closure and the before_provider_request hook so
// the two never drift on what modelConfig normalizeKimiPayload sees.
export function buildKimiRequestModelConfig(
  resolvedModel: KimiResolvedModelConfig,
  model: Model<Api>,
): KimiResolvedModelConfig {
  const discoveredModel = model as Model<Api> & {
    supportsThinkingType?: "only" | "no" | "both";
    supportEfforts?: string[];
    defaultEffort?: string;
  };
  return {
    ...resolvedModel,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: [...model.input],
    reasoning: model.reasoning,
    supportsThinkingType:
      discoveredModel.supportsThinkingType ?? (model.reasoning ? undefined : "no"),
    supportEfforts: discoveredModel.supportEfforts
      ? [...discoveredModel.supportEfforts]
      : undefined,
    defaultEffort: discoveredModel.defaultEffort,
  };
}

export function mergeKimiRequestHeaders(mode: IdentityMode, headers?: HeaderMap): HeaderMap {
  // The overlay is a fail-closed co-owner of identity (advisor #3): it merges
  // the mode's chat identity so compaction / branch-summary / direct callers
  // still carry it. In native mode the resolver returns only a (possibly empty)
  // custom-header set, so this merge is effectively a no-op there. Caller values
  // override our defaults; nulls are retained so pi-ai's null-suppression
  // semantics reach the request builder.
  return { ...resolveKimiIdentityHeaders(mode, "chat"), ...headers };
}

// Factory-owned stream function (WS-F). The returned closure reads request
// behavior live off `state` (resolved model, uploads, model registry, and the
// per-factory upload/schema caches) rather than any module-global, so two
// factories built with different config never leak into one another. Production
// registers createKimiStreamSimple(state) as the overlay's streamSimple.
export function createKimiStreamSimple(state: KimiRuntimeState): KimiStreamSimple {
  return (model, context, options) => streamKimi(state, model, context, options);
}

// Builds ephemeral default-config state for a bare/direct caller (exported
// test seam for the deep-clone invariant below; also the sole implementation
// behind streamSimpleKimi). Every field is freshly constructed per call —
// including uploadCache/schemaCache — so two bare callers never share a
// cache with each other (WS-F isolation) or with the module-global default.
// config uses structuredClone rather than a shallow `{ ...DEFAULT_KIMI_CODE_CONFIG }`
// spread: a shallow spread shares nested objects (uploads/provider/image/model)
// with the non-frozen module global, so an in-place nested write by a caller
// (e.g. state.config.uploads.thresholdBytes = x) would corrupt the process-wide
// default for every other caller. DEFAULT_KIMI_CODE_CONFIG is plain data, so
// structuredClone is cheap and exact — consistent with production's
// loadKimiCodeConfig deep-clone path (config.ts).
export function buildBareCallerKimiState(model: Model<Api>): KimiRuntimeState {
  return {
    cwd: process.cwd(),
    config: structuredClone(DEFAULT_KIMI_CODE_CONFIG),
    resolvedModel: {
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: ["text"],
      reasoning: model.reasoning,
      reasoningMap: {},
      thinkingKeep: null,
      generation: {},
    },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
  };
}

// Stateless convenience: builds ephemeral default-config state per call. This
// is NOT a module-global (each invocation is fully isolated) — production
// always uses createKimiStreamSimple(state) so per-factory config/caches apply.
// Kept for bare/direct callers and tests that only need default-config
// behavior; the closure overrides the per-model fields (context/maxTokens/
// input/reasoning) from the request model, so the placeholder resolved model
// in buildBareCallerKimiState only supplies the request-independent defaults
// (empty reasoning map, no thinking-keep, no generation caps).
export function streamSimpleKimi(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  return streamKimi(buildBareCallerKimiState(model), model, context, options);
}

function streamKimi(
  state: KimiRuntimeState,
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const filtered = createAssistantMessageEventStream();
  // API-key user: Pi resolved a real options.apiKey. OAuth user: Pi left
  // options.apiKey empty and handed the bearer in options.headers.Authorization
  // instead (§4.3) — isBearerMode pins which shape stays authoritative for the
  // whole call, including retries after a forced refresh (native OAuth must
  // keep going out as `Authorization: Bearer`, never get rewritten into
  // apiKey, DoD line 646).
  const initialApiKey = resolveKimiApiKey(options?.apiKey);
  const isBearerMode = !initialApiKey;
  const initialKey = initialApiKey || stripBearer(options?.headers?.Authorization) || "";

  // No auto-injection of prompt_cache_key by default (§4.4 cache row; C3.2):
  // only an explicit options.prompt_cache_key override seeds it. sessionId no
  // longer feeds the cache key — Pi's native cache-control stays authoritative.
  const cacheKeyOverride = (
    options as (SimpleStreamOptions & { prompt_cache_key?: unknown }) | undefined
  )?.prompt_cache_key;
  const cacheKey =
    typeof cacheKeyOverride === "string" && cacheKeyOverride.length > 0
      ? cacheKeyOverride
      : undefined;
  const cacheRetention = resolveCacheRetention(options?.cacheRetention);
  const modelConfig = buildKimiRequestModelConfig(state.resolvedModel, model);
  // Dispatch keys off the model's own canonical `api` — never a module-global
  // protocol flag, never a custom "kimi-*" id (WS-A item 1). Native Kimi
  // models are always "anthropic-messages"; kimi-override models are always
  // "openai-completions" (the single override transport). Anthropic is the
  // else branch, matching the native default.
  const apiProtocol: "anthropic-messages" | "openai-completions" =
    model.api === OVERRIDE_KIMI_API ? OVERRIDE_KIMI_API : NATIVE_KIMI_API;
  const originalOnPayload = options?.onPayload;
  const originalOnResponse = options?.onResponse;
  // The pi-side model id ("kimi-for-coding") is what users select via /model
  // and what gets persisted into sessions. A discovered wire model id (e.g. a
  // versioned alias the server exposes) may ride on the model object
  // (models.ts applies catalog extras onto it at registration time) and gets
  // rewritten into the request payload here so /v1/chat/completions and
  // /v1/messages see the real wire id.
  const wireModelId = (model as Model<Api> & { wireModelId?: unknown }).wireModelId;
  const boundRefreshAccessToken = (token: string) =>
    forceRefreshKimiAuth(state.modelRegistry, token, { signal: options?.signal });
  // Shared by both the in-stream "error" event branch and the thrown-error
  // catch block below: attempt exactly one forced refresh and log the
  // WS-D item 3 outcome. Returns the new token on success, or null when the
  // refresh didn't rotate the credential — meaning /login itself is dead,
  // not just the in-memory token — so the caller should surface
  // KIMI_LOGIN_REQUIRED_MESSAGE instead of the raw upstream error.
  const tryForcedRefresh = async (key: string): Promise<string | null> => {
    const refreshed = await boundRefreshAccessToken(key);
    if (refreshed && refreshed !== key) return refreshed;
    console.error(
      "[kimi-coding] refresh did not yield a new token, surfacing /login kimi-coding error",
    );
    return null;
  };
  const buildPatchedOptions = (token: string): SimpleStreamOptions => {
    const upload: Uploader | undefined = token
      ? (mimeType, data) =>
          uploadKimiFile(token, mimeType, data, state.config.uploads.thresholdBytes, {
            refreshAccessToken: boundRefreshAccessToken,
            signal: options?.signal,
            identityHeaders: state.config.provider.identityHeaders,
          })
      : undefined;
    // Only forward apiKey if this call is actually apiKey-mode — never
    // override the caller's OAuth bearer (carried in headers) with an
    // apiKey field, and never override an empty caller credential.
    const apiKeyOverride = !isBearerMode && token ? { apiKey: token } : {};
    // Bearer-mode retries after a forced refresh must carry the NEW token —
    // the caller's original headers are otherwise stale on every retry.
    const headerOverride: HeaderMap =
      isBearerMode && token ? { Authorization: `Bearer ${token}` } : {};
    return {
      ...options,
      ...apiKeyOverride,
      // Cast to whatever headers shape the installed pi-ai declares:
      // Record<string, string> on pi <=0.79, ProviderHeaders on >=0.80.8.
      headers: mergeKimiRequestHeaders(state.config.provider.identityHeaders, {
        ...(options?.headers as HeaderMap | undefined),
        ...headerOverride,
      }) as SimpleStreamOptions["headers"],
      onPayload: async (payload, modelData) => {
        let nextPayload: unknown = payload;
        const payloadCtx: KimiPayloadContext = {
          api: apiProtocol,
          upload,
          uploadCacheScope: token ? `${model.baseUrl}:${token}` : undefined,
          uploadCache: state.uploadCache,
          schemaCache: state.schemaCache,
          cacheKey,
          cacheRetention,
          reasoning: options?.reasoning,
          reasoningKey: state.reasoningKey,
          modelConfig,
          imageMaxEdgePx: state.config.image.max_edge_px,
          signal: options?.signal,
        };
        const rewriteWireModelId = (p: JsonRecord): void => {
          if (typeof wireModelId === "string" && wireModelId && p.model === "kimi-for-coding") {
            p.model = wireModelId;
          }
        };
        // Shared by both passes below: run the full mutation pipeline (gate +
        // upload/compress + normalize) then rewrite the wire model id. Both
        // call sites need the identical pair, in the same order, against
        // whatever payload is current at that point.
        const runMutationPass = async (p: unknown): Promise<void> => {
          if (!isRecord(p)) return;
          await applyKimiPayloadMutations(p, payloadCtx);
          rewriteWireModelId(p);
        };

        // First pass: upload (step 2) + normalize, so originalOnPayload (the
        // fork's before_provider_request dispatch) receives an already-Kimi
        // wire payload — the contract onPayload callers rely on.
        await runMutationPass(nextPayload);

        if (originalOnPayload) {
          const res = await originalOnPayload(nextPayload, modelData);
          if (res !== undefined) nextPayload = res;
        }

        // Second, fail-closed pass: the overlay has the final word on the wire.
        // A downstream before_provider_request hook (ours re-run with a
        // reasoning-less ctx, or a third party's) can leave the Kimi wire not
        // just un-normalized but carrying a RAW image it injected AFTER pass-1 —
        // an unsupported-format image that would bypass the magic-byte gate, or
        // an oversized supported image that would bypass compression/upload. So
        // pass-2 re-runs the FULL mutation pipeline (gate + upload/compress +
        // normalize), not just normalize, making the overlay the fail-closed
        // wire owner for post-hook mutations too. It is idempotent for
        // already-processed parts: canonical images gate to themselves, ms://
        // handles are skipped, the content-addressed upload cache prevents
        // re-upload, and an in-budget image hits the compressor's pre-decode
        // passthrough. The re-run is not free for an inline, below-threshold
        // image (the common case): pass-1 writes no cache entry when upload()
        // returns null, so pass-2 re-does parse + cache-key hash + a full base64
        // decode/sniff before the compressor's passthrough short-circuits — still
        // byte-stable, still milliseconds. Always re-running is deliberate: a
        // third-party hook's in-place mutation cannot be cheaply detected, and
        // guessing wrong would fail open, so we re-assert unconditionally.
        await runMutationPass(nextPayload);

        return nextPayload;
      },
      onResponse: async (response, modelData) => {
        // Capture the server troubleshooting id off the real streaming path
        // (R3). headersToRecord lowercases keys (fetch Headers.entries()), but a
        // case-insensitive read costs nothing and survives an SDK that preserves
        // casing. Capture first, then chain so a throwing caller handler cannot
        // drop the id.
        const traceId = readHeaderCaseInsensitive(response.headers, "x-trace-id");
        if (traceId) state.lastTraceId = traceId;
        if (originalOnResponse) await originalOnResponse(response, modelData);
      },
    };
  };

  // R2 inbound observation: echo back the reasoning-key dialect the peer speaks.
  // Pi's openai-completions parser records the winning wire reasoning field name
  // verbatim in each thinking block's `thinkingSignature`
  // (openai-completions.ts:499-506); it reaches us here on the streamed event's
  // `partial` message. Persisting it on factory state lets the next turn's
  // preserved-thinking back-fill (payload.ts) echo the same key. Gated to
  // openai-completions: on anthropic-messages `thinkingSignature` carries an
  // opaque encrypted payload, not a field name (pi-ai types.ts:343-347), and one
  // factory serves both protocols, so an unguarded write would cross-contaminate
  // the dialect (review I6). Only the known reasoning keys are accepted; anything
  // else (Pi's "reasoning_text", an encrypted blob) falls through to the default.
  const observeReasoningKey = (event: AssistantMessageEvent): void => {
    if (apiProtocol !== OVERRIDE_KIMI_API) return;
    const content = (event as { partial?: { content?: unknown } }).partial?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (
        isRecord(block) &&
        block.type === "thinking" &&
        typeof block.thinkingSignature === "string" &&
        (KNOWN_REASONING_KEYS as readonly string[]).includes(block.thinkingSignature)
      ) {
        state.reasoningKey = block.thinkingSignature;
        return;
      }
    }
  };

  void (async () => {
    let attempt = 0;
    let currentKey = initialKey;

    while (true) {
      const patchedOptions = buildPatchedOptions(currentKey);
      // model.baseUrl/compat/headers ride along unchanged: native models
      // carry Pi's own values (including the forceAdaptiveThinking /
      // allowEmptySignature compat flags and https://api.kimi.com/coding),
      // and kimi-override models already carry the /coding/v1 base URL and
      // merged compat set at registration time (src/models.ts). Neither mode
      // needs a per-request override here.
      const upstream =
        apiProtocol === "openai-completions"
          ? streamSimpleOpenAICompletions(
              model as Model<"openai-completions">,
              context,
              patchedOptions,
            )
          : streamSimpleAnthropic(model as Model<"anthropic-messages">, context, patchedOptions);

      let shouldRetry = false;
      let prefixBuffer: AssistantMessageEvent[] = [];

      try {
        for await (const event of filterEmptyResponseStream(upstream)) {
          // streamAnthropic emits a synthetic "start" event synchronously,
          // before the for-await loop begins iterating and therefore before
          // the HTTP request is actually made.  If the request 401s, the loop
          // throws and the catch block emits "error".  Without buffering, the
          // "start" event (which carries an empty AssistantMessage) leaks into
          // the session history and the TUI, leaving a phantom empty assistant
          // bubble.  We buffer "start" events and only flush them once we see
          // a non-error event that proves the stream is alive.
          if (event.type === "start") {
            prefixBuffer.push(event);
            continue;
          }

          // R2: learn the reasoning-key dialect from the response as it streams.
          observeReasoningKey(event);

          // Speculative OAuth refresh on the first auth error. We retry once
          // so short-lived Kimi tokens invalidated before the local expires
          // timestamp lapses don't surface as raw 401s to the user.
          let eventToPush: AssistantMessageEvent = event;
          if (
            attempt === 0 &&
            event.type === "error" &&
            isKimiAuthErrorMessage(event.error?.errorMessage)
          ) {
            console.error(
              `[kimi-coding] upstream error on first event, attempting refresh: ${event.error?.errorMessage?.slice(0, 200)}`,
            );
            const refreshed = await tryForcedRefresh(currentKey);
            if (refreshed) {
              console.error("[kimi-coding] retrying stream with refreshed token");
              currentKey = refreshed;
              shouldRetry = true;
              break; // discard prefixBuffer — don't leak the stale start
            }
            eventToPush = {
              ...event,
              error: { ...event.error, errorMessage: KIMI_LOGIN_REQUIRED_MESSAGE },
            };
          }

          // First non-start, non-retry event: flush buffered prefix, then
          // stream normally.
          for (const e of prefixBuffer) filtered.push(e);
          prefixBuffer = [];
          filtered.push(eventToPush);
        }

        // Stream ended normally: flush any remaining buffered starts.
        if (!shouldRetry) {
          for (const e of prefixBuffer) filtered.push(e);
        }
      } catch (err) {
        // Upstream threw rather than emitting a stream `error` event. This can
        // be the same stale-token 401 surfaced as an exception (depending on
        // the SDK path / network layer), so mirror the in-stream refresh
        // branch: on attempt 0, try one OAuth refresh + retry. Either way,
        // discard `prefixBuffer` — we never confirmed the stream actually
        // started, and flushing the buffered `start` would resurrect the
        // phantom empty assistant message this PR set out to fix.
        console.error("[kimi-coding] stream error:", err);
        let authRefreshFailed = false;
        if (attempt === 0 && isKimiAuthErrorMessage(err instanceof Error ? err.message : err)) {
          const refreshed = await tryForcedRefresh(currentKey);
          if (refreshed) {
            console.error("[kimi-coding] retrying stream after thrown error with refreshed token");
            currentKey = refreshed;
            shouldRetry = true;
          } else {
            authRefreshFailed = true;
          }
        }
        if (!shouldRetry) {
          filtered.push({
            type: "error",
            reason: "error",
            error: {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              content: [],
              stopReason: "error",
              errorMessage: authRefreshFailed
                ? KIMI_LOGIN_REQUIRED_MESSAGE
                : err instanceof Error
                  ? err.message
                  : String(err),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: Date.now(),
            },
          });
        }
      }

      if (shouldRetry) {
        attempt++;
        continue;
      }
      break;
    }
  })();

  return filtered;
}
