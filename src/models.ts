// Model identity: discovery against the server's /v1/models endpoint, plus the
// extras-merging helpers used by provider registration. Historically also fed
// pi's OAuth modifyModels hook; that hook was retired in plan PR 2/3 — Pi's
// own getProviderAuth resolution replaces it (src/auth.ts).

import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type {
  KimiInputModality,
  KimiResolvedModelConfig,
  ModelConfig,
  ModelReasoningMap,
} from "./config.ts";

import { type KimiWireProtocol, OVERRIDE_KIMI_API, getDefaultBaseUrl } from "./constants.ts";

// Startup-assertion silent-inert guard (§4.2/§4.4, §10 I10). Pi's
// provider-composer overlay dispatch is gated on `model.api === overlay.api`;
// a mismatch makes the overlay silently inert (the request falls through to
// native dispatch with none of this package's middleware — device headers,
// payload normalization, auth). Every native Kimi model is expected to carry
// `overlayApi`; a divergence should not happen with Pi's own kimi-coding
// provider, but if it ever does the operator needs an actionable warning, not
// a silently broken session, so this never throws (E8).
export function assertNativeKimiApiMatchesOverlay(
  nativeModels: readonly Model<Api>[],
  overlayApi: Api,
): void {
  for (const model of nativeModels) {
    if (model.api === overlayApi) continue;
    console.warn(
      `[pi-provider-kimi-code] native model "${model.id}" has api "${model.api}", but the ` +
        `registered overlay only handles "${overlayApi}". Pi's provider composer silently skips ` +
        `the overlay for this model — requests for it dispatch through native Kimi handling with ` +
        `none of this package's middleware (device headers, payload normalization, credential ` +
        `resolution). This should not happen with Pi's own kimi-coding provider; if it does, file ` +
        `an issue against pi-provider-kimi-code.`,
    );
  }
}

export interface KimiModelMetadata {
  wireModelId?: string;
  modelDisplay?: string;
  contextLength?: number;
  supportsReasoning?: boolean;
  supportsImageIn?: boolean;
  supportsVideoIn?: boolean;
  supportsThinkingType?: "only" | "no" | "both";
  protocol?: KimiWireProtocol;
  supportEfforts?: string[];
  defaultEffort?: string;
}

export interface KimiOAuthExtras extends KimiModelMetadata {
  modelCatalog?: Record<string, KimiModelMetadata>;
  modelCatalogVersion?: number;
}

function mergeInputModalities(
  input: readonly KimiInputModality[],
  extras: Partial<Pick<KimiOAuthExtras, "supportsImageIn" | "supportsVideoIn">>,
): KimiInputModality[] {
  const next = new Set<KimiInputModality>(input);
  next.add("text");
  if (typeof extras.supportsImageIn === "boolean") {
    if (extras.supportsImageIn) next.add("image");
    else next.delete("image");
  }
  if (typeof extras.supportsVideoIn === "boolean") {
    if (extras.supportsVideoIn) next.add("video");
    else next.delete("video");
  }
  return (["text", "image", "video"] as const).filter((modality) => next.has(modality));
}

// Pricing per million tokens in USD.
// Sources: https://www.kimi.com/resources/kimi-k2-7-code-pricing
//          https://www.kimi.com/resources/kimi-k3-pricing
const COST_STANDARD = { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95 };
const COST_HIGH_SPEED = { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 1.9 };
const COST_K3 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 };

export const KIMI_CODING_MODEL_ID = "kimi-for-coding";
export const KIMI_CODING_HIGHSPEED_MODEL_ID = "kimi-for-coding-highspeed";
export const KIMI_K3_MODEL_ID = "k3";
export const KIMI_MODEL_CATALOG_VERSION = 1;

function resolveModelCost(
  modelId: string,
  modelDisplay?: string,
): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} {
  if (modelId === KIMI_K3_MODEL_ID) return COST_K3;
  if (modelId === KIMI_CODING_MODEL_ID) return COST_STANDARD;
  if (modelId === KIMI_CODING_HIGHSPEED_MODEL_ID || /high\s*speed/i.test(modelDisplay ?? "")) {
    return COST_HIGH_SPEED;
  }
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

// Policy: a model's output cap tracks its context window unless the caller
// explicitly requests a different cap. pi-ai clamps the request cap to
// contextWindow - used - 4096 (clampMaxTokensToContext in
// @earendil-works/pi-ai), so setting maxTokens to the window yields the official
// kimi-code behavior (computeCompletionBudgetCap: maxCtx, clamped to
// maxCtx - usedContext) instead of a fixed small cap that truncates long
// max-effort reasoning (reasoning_content counts toward the cap). A deliberate
// per-request cap still wins (options.maxTokens ?? model.maxTokens). Reconcile
// wherever contextWindow is authored so the two stay in lockstep.
//
// True while the cap is "unset": tracking the context window (either the
// caller never supplied a maxTokens baseline — buildKimiModelFromConfig below
// defaults it to the window — or an earlier call here already capped it,
// before discovery grew the window). No config/native default is hardcoded
// (WS-H, DoD "no native value hardcoded") — the baseline is always an
// explicit caller-supplied parameter (buildKimiModelFromConfig's `baseline`
// argument; production never calls this path, see its own doc comment).
function isWindowTrackedMaxTokens(model: Model<Api>): boolean {
  return model.maxTokens === model.contextWindow;
}

// Production never builds models this way (native/override both start from
// Pi's own native snapshot, src/provider-override.ts / src/companion.ts) —
// this is a test-only construction helper (tests/model-max-tokens.test.ts,
// tests/discovery.test.ts). `baseline` supplies the context/output limits
// explicitly: omitting `maxTokens` defaults the cap to the window (the
// "unset" case above); passing it pins an explicit override that survives a
// later applyKimiOAuthExtrasToModel window grow.
export function buildKimiModelFromConfig(
  config: ModelConfig,
  modelId = KIMI_CODING_MODEL_ID,
  baseline: { contextWindow: number; maxTokens?: number },
): Model<Api> {
  const isHighSpeed = modelId === KIMI_CODING_HIGHSPEED_MODEL_ID;
  const name =
    modelId === KIMI_K3_MODEL_ID
      ? "Kimi K3"
      : isHighSpeed
        ? "Kimi for Coding High Speed"
        : modelId === KIMI_CODING_MODEL_ID
          ? "Kimi for Coding"
          : modelId;
  return {
    id: modelId,
    name,
    reasoning: config.reasoning,
    input: [...config.input] as unknown as ("text" | "image" | "video")[],
    cost: { ...resolveModelCost(modelId) },
    contextWindow: baseline.contextWindow,
    maxTokens: baseline.maxTokens ?? baseline.contextWindow,
  } as Model<Api>;
}

export function resolveKimiModelConfig(
  config: ModelConfig,
  extras: Partial<KimiOAuthExtras>,
): KimiResolvedModelConfig {
  const resolved: KimiResolvedModelConfig = { ...config, input: [...config.input] };
  if (typeof extras.contextLength === "number" && extras.contextLength > 0) {
    resolved.contextWindow = extras.contextLength;
  }
  if (typeof extras.supportsThinkingType === "string") {
    resolved.supportsThinkingType = extras.supportsThinkingType;
    resolved.reasoning = extras.supportsThinkingType !== "no";
  } else if (typeof extras.supportsReasoning === "boolean") {
    resolved.reasoning = extras.supportsReasoning;
  }
  if (typeof extras.supportsImageIn === "boolean" || typeof extras.supportsVideoIn === "boolean") {
    resolved.input = mergeInputModalities(resolved.input, extras);
  }
  if (extras.supportEfforts) resolved.supportEfforts = [...extras.supportEfforts];
  if (extras.defaultEffort) resolved.defaultEffort = extras.defaultEffort;
  return resolved;
}

export function getKimiModelMetadata(extras: KimiOAuthExtras, modelId: string): KimiModelMetadata {
  const discovered = extras.modelCatalog?.[modelId];
  if (discovered) return discovered;
  return modelId === KIMI_CODING_MODEL_ID ? extras : {};
}

const KIMI_DISCOVERY_KEYS = [
  "wireModelId",
  "modelDisplay",
  "contextLength",
  "supportsReasoning",
  "supportsImageIn",
  "supportsVideoIn",
  "supportsThinkingType",
  "protocol",
  "supportEfforts",
  "defaultEffort",
  "modelCatalog",
] as const;

// Credentials always carry access/refresh/expires, so discovery presence must
// be checked on the metadata fields themselves. Empty means either a legacy
// pre-discovery credential or a failed discovery during login/refresh.
export function hasKimiModelMetadata(extras: KimiOAuthExtras): boolean {
  return KIMI_DISCOVERY_KEYS.some((key) => extras[key] !== undefined);
}

// An auth failure presents as a CAPABILITY change, which is why this warns.
// The thinking-level list is derived from catalog discovery metadata, so when a
// refresh fails the provider falls back to models with no `supportEfforts`,
// buildKimiThinkingLevelMap returns undefined, and pi's UI - having no
// constraint to apply - offers every level it knows. Nothing errors: the menu
// simply grows silently from three entries to eight, and the extra ones are
// rejected at request time. That happened on 2026-08-08 (a rotated-away Kimi
// refresh token) and read as a provider regression rather than a login
// problem. Warned once per model id so a long session says it once.
const warnedMissingEfforts = new Set<string>();

export function __resetMissingEffortWarnings(): void {
  warnedMissingEfforts.clear();
}

function warnMissingEffortMetadata(modelId: string): void {
  if (warnedMissingEfforts.has(modelId)) return;
  warnedMissingEfforts.add(modelId);
  console.warn(
    `[kimi-coding] ${modelId}: no thinking-effort metadata from the model catalog, ` +
      `so every thinking level is being offered and the unsupported ones will be ` +
      `rejected by the API. This usually means the catalog refresh failed - check ` +
      `authentication (a stale Kimi credential is the common cause) and re-run /models.`,
  );
}

export function buildKimiThinkingLevelMap(
  reasoningMap: ModelReasoningMap,
  extras: Pick<KimiModelMetadata, "supportEfforts" | "supportsThinkingType">,
): ThinkingLevelMap | undefined {
  if (!extras.supportEfforts?.length) return undefined;
  const map = {
    off: extras.supportsThinkingType === "only" ? null : "off",
  } as ThinkingLevelMap & Record<string, string | null>;
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const entry = reasoningMap[level];
    map[level] =
      entry?.enabled && entry.effort && extras.supportEfforts.includes(entry.effort)
        ? entry.effort
        : null;
  }
  return map;
}

export function applyKimiOAuthExtrasToModel(
  model: Model<Api>,
  extras: KimiModelMetadata,
  reasoningMap?: ModelReasoningMap,
): Model<Api> {
  // Capture before extras grow the window: a window-tracked cap must follow
  // the new window, an explicit cap must survive unchanged.
  const windowTracked = isWindowTrackedMaxTokens(model);
  const next: Model<Api> & {
    wireModelId?: string;
    supportsThinkingType?: "only" | "no" | "both";
    wireProtocol?: KimiWireProtocol;
    supportEfforts?: string[];
    defaultEffort?: string;
  } = { ...model };
  if (typeof extras.modelDisplay === "string" && extras.modelDisplay) {
    next.name =
      model.id === KIMI_K3_MODEL_ID && /^k3$/i.test(extras.modelDisplay)
        ? "Kimi K3"
        : extras.modelDisplay;
    next.cost = resolveModelCost(model.id, extras.modelDisplay);
  }
  if (typeof extras.contextLength === "number" && extras.contextLength > 0) {
    next.contextWindow = extras.contextLength;
  }
  if (typeof extras.wireModelId === "string" && extras.wireModelId) {
    next.wireModelId = extras.wireModelId;
  }
  if (typeof extras.supportsThinkingType === "string") {
    next.reasoning = extras.supportsThinkingType !== "no";
    next.supportsThinkingType = extras.supportsThinkingType;
  } else if (typeof extras.supportsReasoning === "boolean") {
    next.reasoning = extras.supportsReasoning;
    next.supportsThinkingType = undefined;
  }
  if (typeof extras.supportsImageIn === "boolean" || typeof extras.supportsVideoIn === "boolean") {
    const input = mergeInputModalities(next.input as KimiInputModality[], extras);
    (next as unknown as { input: string[] }).input = input;
  }
  if (extras.protocol) next.wireProtocol = extras.protocol;
  if (extras.supportEfforts) next.supportEfforts = [...extras.supportEfforts];
  else delete next.supportEfforts;
  if (extras.defaultEffort) next.defaultEffort = extras.defaultEffort;
  else delete next.defaultEffort;
  if (reasoningMap) {
    const thinkingLevelMap = buildKimiThinkingLevelMap(reasoningMap, extras);
    if (thinkingLevelMap) next.thinkingLevelMap = thinkingLevelMap;
    else {
      delete next.thinkingLevelMap;
      // Only for models that DO reason: a non-reasoning model legitimately has
      // no level map, and warning there would be noise on every load.
      if (next.reasoning) warnMissingEffortMetadata(model.id);
    }
  }
  // Reconcile the output cap with the (possibly discovery-updated) window.
  if (windowTracked) next.maxTokens = next.contextWindow;
  return next;
}

// =============================================================================
// kimi-override mode: clone the native snapshot onto openai-completions
// =============================================================================
// Deliberately independent of applyKimiOAuthExtrasToModel above: that helper
// derives `cost` from a catalog-advertised display name and deletes
// `thinkingLevelMap` when the catalog carries no efforts for the model — both
// wrong here. §6: native wins for everything the catalog does not advertise
// (output limits, prices, compat); the catalog-advertised map wins over
// native absence, native wins when the catalog is silent/unavailable, and a
// map is never synthesized from local defaults.

function cloneModelForOverride(
  native: Model<Api>,
  metadata: KimiModelMetadata | undefined,
  reasoningMap: ModelReasoningMap,
): Model<Api> {
  const next: Model<Api> & {
    wireModelId?: string;
    supportsThinkingType?: "only" | "no" | "both";
    supportEfforts?: string[];
    defaultEffort?: string;
  } = {
    ...native,
    api: OVERRIDE_KIMI_API,
    baseUrl: getDefaultBaseUrl(),
    // Additive merge (E9): never drop native compat flags
    // (allowEmptySignature/forceAdaptiveThinking live on the anthropic
    // compat variant; deferredToolsMode on the openai-completions one — the
    // cast is deliberate, carrying both onto one clone is the point).
    compat: {
      ...(native.compat as Record<string, unknown> | undefined),
      deferredToolsMode: "kimi",
    },
  } as Model<Api>;

  if (!metadata) return next;

  // Overlay only server-advertised fields. Output limits (contextWindow
  // partially excepted below — only when the catalog positively advertises
  // it), prices, and compat are never touched here.
  if (typeof metadata.modelDisplay === "string" && metadata.modelDisplay) {
    next.name = metadata.modelDisplay;
  }
  if (typeof metadata.contextLength === "number" && metadata.contextLength > 0) {
    next.contextWindow = metadata.contextLength;
  }
  if (typeof metadata.wireModelId === "string" && metadata.wireModelId) {
    next.wireModelId = metadata.wireModelId;
  }
  if (typeof metadata.supportsThinkingType === "string") {
    next.reasoning = metadata.supportsThinkingType !== "no";
    next.supportsThinkingType = metadata.supportsThinkingType;
  } else if (typeof metadata.supportsReasoning === "boolean") {
    next.reasoning = metadata.supportsReasoning;
  }
  if (
    typeof metadata.supportsImageIn === "boolean" ||
    typeof metadata.supportsVideoIn === "boolean"
  ) {
    const input = mergeInputModalities(next.input as KimiInputModality[], metadata);
    (next as unknown as { input: string[] }).input = input;
  }
  if (metadata.supportEfforts) next.supportEfforts = [...metadata.supportEfforts];
  if (metadata.defaultEffort) next.defaultEffort = metadata.defaultEffort;

  // Thinking-map precedence: the catalog map wins only when the catalog
  // actually advertises efforts for this model; otherwise `next` already
  // carries whatever native had (present or absent) from the initial
  // `...native` spread above — never synthesized, never stripped.
  const catalogThinkingMap = buildKimiThinkingLevelMap(reasoningMap, metadata);
  if (catalogThinkingMap) next.thinkingLevelMap = catalogThinkingMap;

  return next;
}

/**
 * Builds the kimi-override transport's model list from a cached native
 * snapshot (R6 — snapshot once, never re-derive from an already-overridden
 * registry) plus whatever catalog extras discovery has found so far (may be
 * empty — override MVP must work with no catalog at all, WS-B acceptance).
 *
 * Exclusions (never silently bypassed, §6):
 *  - a catalog id with no matching native model (e.g. an account-specific
 *    model this package has no baseline metadata for) is rejected with a
 *    startup warning naming the id, never registered with guessed metadata;
 *  - a native model whose catalog entry advertises a `protocol` other than
 *    the single override transport (openai-completions) is excluded from the
 *    override with a startup warning naming the id — the override is
 *    single-transport (one registration, one `extension.api`; review I2).
 */
export function buildOverrideModels(
  nativeSnapshot: readonly Model<Api>[],
  extras: KimiOAuthExtras,
  reasoningMap: ModelReasoningMap,
): Model<Api>[] {
  const catalog =
    extras.modelCatalogVersion === KIMI_MODEL_CATALOG_VERSION ? extras.modelCatalog : undefined;
  const nativeIds = new Set(nativeSnapshot.map((model) => model.id));

  if (catalog) {
    for (const id of Object.keys(catalog)) {
      if (nativeIds.has(id)) continue;
      console.warn(
        `[pi-provider-kimi-code] kimi-override: catalog model "${id}" has no native baseline; ` +
          `excluded rather than registered with guessed metadata.`,
      );
    }
  }

  const models: Model<Api>[] = [];
  for (const native of nativeSnapshot) {
    const metadata = catalog?.[native.id];
    // A registration cannot leave one model on the native path while
    // overriding the rest: registering `models` replaces the composer's
    // whole model list and strips headers for the ones it does keep (§4.2),
    // so "left native" is unreachable here — the model is simply unavailable
    // while kimi-override mode is active. The fork's API-indexed stream map
    // (§4.2, models.ts:750-753) is the future mixed-protocol path that would
    // let a conflicting model stay reachable without switching modes.
    if (metadata?.protocol && metadata.protocol !== "kimi") {
      console.warn(
        `[pi-provider-kimi-code] kimi-override: catalog model "${native.id}" advertises protocol ` +
          `"${metadata.protocol}", which conflicts with the single openai-completions override ` +
          `transport; unavailable in override mode. Switch provider.mode to "native" to use it.`,
      );
      continue;
    }
    models.push(cloneModelForOverride(native, metadata, reasoningMap));
  }
  return models;
}
