// Catalog I/O (WS-C, plan PR 8): the store-backed `refreshModels` extension
// hook implementing the fork's RefreshModelsContext contract, plus the URL
// helpers and server-response parsing it shares with the rest of the
// package. Split out of models.ts so the network/store surface stays
// isolated from the pure model-building, snapshot, and override-merge logic
// that lives there.

import type { Api, Model, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import type { KimiWireProtocol } from "./constants.ts";
import { NATIVE_KIMI_API, getBaseUrl, getDefaultBaseUrl } from "./constants.ts";
import { resolveKimiIdentityHeaders } from "./device.ts";
import { drainResponseBody, forceRefreshKimiAuth } from "./auth.ts";
import {
  applyKimiOAuthExtrasToModel,
  buildOverrideModels,
  getKimiModelMetadata,
  KIMI_CODING_MODEL_ID,
  KIMI_MODEL_CATALOG_VERSION,
  resolveKimiModelConfig,
  type KimiModelMetadata,
  type KimiOAuthExtras,
} from "./models.ts";
import type { KimiRuntimeState } from "./runtime-state.ts";

// Reused as-is from the retired ad-hoc discovery flow (plan PR 3): a fetch
// past this deadline is treated as a failure, keeping the last valid
// snapshot (§6). Freshness (below) is a separate, additive gate: it avoids
// even attempting a fetch on a non-forced refresh that just ran.
export const CATALOG_TIMEOUT_MS = 2500;

// R-C4: the fork's built-in fetchModels wrapper has no time-based freshness
// (only the etag conditional). This package adds a TTL on top so a session that
// already refreshed its catalog does not re-fetch on every subsequent non-forced
// `refresh({allowNetwork:true})` call (replaces the removed metadata-presence
// gate). The `/model` selector refreshes WITHOUT force, so this 30-minute window
// is what stops each `/model` open from refetching; `force:true` (and the
// `/models` command) bypasses it entirely, same as it bypasses the etag
// conditional. 30 min is still far tighter than Pi's generic overlay (4 h,
// REMOTE_CATALOG_REFRESH_INTERVAL_MS) but far less aggressive than the prior
// 5 min, which refetched on nearly every `/model` open.
export const CATALOG_FRESHNESS_TTL_MS = 30 * 60_000;

interface KimiServerModel {
  id?: unknown;
  display_name?: unknown;
  context_length?: unknown;
  supports_reasoning?: unknown;
  supports_image_in?: unknown;
  supports_video_in?: unknown;
  supports_thinking_type?: unknown;
  protocol?: unknown;
  think_efforts?: unknown;
}

function parseSupportsThinkingType(value: unknown): "only" | "no" | "both" | undefined {
  if (value === "only" || value === "no" || value === "both") return value;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseThinkEfforts(value: unknown): {
  supportEfforts?: string[];
  defaultEffort?: string;
} {
  if (!isRecord(value) || value.support !== true) return {};
  const validEfforts = Array.isArray(value.valid_efforts)
    ? value.valid_efforts.filter(
        (effort): effort is string => typeof effort === "string" && !!effort,
      )
    : [];
  return {
    ...(validEfforts.length > 0 ? { supportEfforts: validEfforts } : {}),
    ...(typeof value.default_effort === "string" && value.default_effort
      ? { defaultEffort: value.default_effort }
      : {}),
  };
}

// Read-side legacy healing (§4.4, companion follow-up): prior package
// versions wrote the wire-protocol value "openai" — a package-invented
// literal the catalog server never actually sends (it sends "kimi" |
// "anthropic", absent ⇒ "kimi") — into both the parsed catalog response and
// the persisted model store's `wireProtocol` field. New writes always emit
// "kimi" (applyKimiOAuthExtrasToModel writes extras.protocol verbatim, and
// that value now only ever comes from here or from the store, both
// normalized); this maps an old stored "openai" back to "kimi" on read so a
// stale value neither fails the KimiWireProtocol type nor misreads as a
// protocol conflict against the single openai-completions transport.
function normalizeWireProtocol(value: unknown): KimiWireProtocol | undefined {
  if (value === "openai") return "kimi";
  if (value === "kimi" || value === "anthropic") return value;
  return undefined;
}

function parseKimiModelMetadata(model: KimiServerModel): KimiModelMetadata | undefined {
  if (typeof model.id !== "string" || !model.id) return undefined;
  const metadata: KimiModelMetadata = { wireModelId: model.id };
  if (typeof model.display_name === "string") metadata.modelDisplay = model.display_name;
  if (typeof model.context_length === "number" && model.context_length > 0) {
    metadata.contextLength = model.context_length;
  }
  const thinkingType = parseSupportsThinkingType(model.supports_thinking_type);
  if (thinkingType) {
    metadata.supportsThinkingType = thinkingType;
  } else if (typeof model.supports_reasoning === "boolean") {
    metadata.supportsReasoning = model.supports_reasoning;
  }
  if (typeof model.supports_image_in === "boolean") {
    metadata.supportsImageIn = model.supports_image_in;
  }
  if (typeof model.supports_video_in === "boolean") {
    metadata.supportsVideoIn = model.supports_video_in;
  }
  const protocol = normalizeWireProtocol(model.protocol);
  if (protocol) metadata.protocol = protocol;
  Object.assign(metadata, parseThinkEfforts(model.think_efforts));
  return metadata;
}

// Reusable pure parse: shared by the online refresh path below (was
// previously only inlined in the retired discoverKimiModelMetadata).
function parseCatalogResponse(json: unknown): KimiOAuthExtras {
  const list = isRecord(json) && Array.isArray(json.data) ? (json.data as KimiServerModel[]) : [];
  const modelCatalog: Record<string, KimiModelMetadata> = {};
  for (const model of list) {
    const metadata = parseKimiModelMetadata(model);
    if (metadata) modelCatalog[metadata.wireModelId!] = metadata;
  }
  const preferred = modelCatalog[KIMI_CODING_MODEL_ID];
  if (!preferred) {
    return Object.keys(modelCatalog).length > 0
      ? { modelCatalog, modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION }
      : {};
  }
  return { ...preferred, modelCatalog, modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION };
}

export function buildModelsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function getModelsUrl(): string {
  return buildModelsUrl(getBaseUrl());
}

export function isOfficialKimiModelsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://api.kimi.com" && parsed.pathname === "/coding/v1/models";
  } catch {
    return false;
  }
}

// R-C3: ModelsStoreEntry carries no version/metadata slot, so cross-restart
// compatibility gating is structural rather than a version tag. Rejects
// override-shaped entries outright (api or baseUrl) as a defence for a
// pre-existing dirty store — this package only ever persists native-shaped
// models (§1.2), so a stored override-shaped entry can only be leftover
// corruption from a bug or a manual edit.
export function isCompatibleStoredModel(model: unknown): model is Model<Api> {
  if (!isRecord(model)) return false;
  if (typeof model.id !== "string" || !model.id) return false;
  if (typeof model.contextWindow !== "number" || !(model.contextWindow > 0)) return false;
  if (!isRecord(model.cost)) return false;
  // modelToKimiModelMetadata reads input.includes(...) on the restored
  // entry; a missing/non-array input would throw there instead of being
  // discarded here.
  if (!Array.isArray(model.input)) return false;
  if (model.api !== NATIVE_KIMI_API) return false;
  if (typeof model.baseUrl === "string" && model.baseUrl === getDefaultBaseUrl()) return false;
  return true;
}

interface StoredModelExtras {
  wireModelId?: string;
  supportsThinkingType?: "only" | "no" | "both";
  wireProtocol?: KimiWireProtocol;
  supportEfforts?: string[];
  defaultEffort?: string;
}

// Inverse of applyKimiOAuthExtrasToModel's overlay (per-model). Lossy in one
// documented way: applyKimiOAuthExtrasToModel special-cases a "k3"
// (case-insensitive) modelDisplay to the literal "Kimi K3" name, which this
// cannot invert back to the original server-advertised string. supportEfforts/
// defaultEffort/protocol/wireModelId are read directly off the stored model's
// own (non-Model<Api>) extra properties, so a model that never had extras
// applied (catalog was silent about it, §6 "native wins") round-trips to an
// empty per-model entry — correct, since there is nothing to restore.
function modelToKimiModelMetadata(model: Model<Api> & StoredModelExtras): KimiModelMetadata {
  const metadata: KimiModelMetadata = {};
  if (model.wireModelId) metadata.wireModelId = model.wireModelId;
  if (model.name) metadata.modelDisplay = model.name;
  if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
    metadata.contextLength = model.contextWindow;
  }
  if (model.supportsThinkingType) metadata.supportsThinkingType = model.supportsThinkingType;
  const input = model.input as unknown as string[];
  metadata.supportsImageIn = input.includes("image");
  metadata.supportsVideoIn = input.includes("video");
  const protocol = normalizeWireProtocol(model.wireProtocol);
  if (protocol) metadata.protocol = protocol;
  if (model.supportEfforts?.length) metadata.supportEfforts = [...model.supportEfforts];
  if (model.defaultEffort) metadata.defaultEffort = model.defaultEffort;
  return metadata;
}

// Persist ⇄ restore inverse (§1.2): rebuilds the KimiOAuthExtras shape
// buildOverrideModels consumes from a list of native-shaped stored models
// (already filtered through isCompatibleStoredModel). The flat top-level
// fields mirror the "kimi-for-coding" entry, matching the shape the retired
// discoverKimiModelMetadata used to hand back (`{...preferred, modelCatalog,
// modelCatalogVersion}`) so getKimiModelMetadata's KIMI_CODING_MODEL_ID
// fallback keeps working unchanged.
export function storedModelsToExtras(models: readonly Model<Api>[]): KimiOAuthExtras {
  const modelCatalog: Record<string, KimiModelMetadata> = {};
  for (const model of models) {
    modelCatalog[model.id] = modelToKimiModelMetadata(model as Model<Api> & StoredModelExtras);
  }
  const preferred = modelCatalog[KIMI_CODING_MODEL_ID];
  return {
    ...preferred,
    modelCatalog,
    modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION,
  };
}

function tokenFromCredential(credential: RefreshModelsContext["credential"]): string | undefined {
  if (!credential) return undefined;
  if (credential.type === "oauth") return credential.access;
  if (credential.type === "api_key") return credential.key;
  return undefined;
}

// Shared by both places createKimiRefreshModels adopts a new extras set
// (cache restore and the online-refresh publish callback): keeps
// modelExtras, resolvedModel, and catalogSource from drifting out of sync.
function applyKimiCatalogExtras(
  state: KimiRuntimeState,
  extras: KimiOAuthExtras,
  catalogSource: "native" | "live" | "cached",
): void {
  state.modelExtras = extras;
  state.resolvedModel = resolveKimiModelConfig(
    state.config.model,
    getKimiModelMetadata(extras, KIMI_CODING_MODEL_ID),
  );
  state.catalogSource = catalogSource;
}

// Whether a successfully fetched catalog came back populated at all. This is
// the discriminator between the two states parseCatalogResponse produces:
//   - degraded / failed refresh -> the response parsed to no models, so extras
//     carries an empty (or absent) modelCatalog (this returns false), the
//     warnable case; and
//   - entitlement -> a populated catalog that simply omits models this account
//     cannot use still carries a non-empty modelCatalog (this returns true),
//     which is normal and must stay silent.
// It deliberately does NOT scope to the native snapshot: getKimiModelMetadata
// falls back to the whole `extras` blob for kimi-for-coding, so a per-snapshot
// probe collapses to "extras is not {}" whenever that id is present and, worse,
// false-alarms on a healthy catalog the moment the snapshot omits it. Reading
// modelCatalog directly is both the true signal and immune to that.
export function catalogHasAnyModelMetadata(extras: KimiOAuthExtras): boolean {
  return Object.keys(extras.modelCatalog ?? {}).length > 0;
}

// Surface a fully-degraded catalog to the user, once per degraded episode per
// factory (WS-F dedup). Reset by a later healthy refresh
// (resetCatalogMetadataWarning) so a fresh degradation re-announces.
//
// The dedup flag is burned only AFTER a delivery actually happens, never
// before: state.notify routes to pi's UI when one is present but is a no-op in
// print/json mode, so we fall back to console.warn (STDERR, like pi's own
// print-mode diagnostics) when notify is unbound or the UI silently drops it.
// Setting the flag first would consume the one-shot on a message nobody saw,
// leaving a headless session degraded with no diagnostic on any channel. Fully
// isolated: a UI-layer throw is caught and still routed to stderr, never
// propagated into the catalog refresh. Exported for tests/discovery.test.ts.
export function notifyCatalogMetadataMissing(state: KimiRuntimeState): void {
  if (state.warnedCatalogMetadataMissing) return;
  const message =
    `Kimi model catalog refresh returned no usable model metadata, so model names, ` +
    `context windows, and the available-model list fall back to built-in defaults until ` +
    `the next successful refresh (your effort/thinking settings are unaffected). Re-run ` +
    `/models to retry.`;
  try {
    if (state.notify) state.notify(message, "warning");
    else console.warn(message);
  } catch {
    // The UI notifier threw (e.g. a stale extension ctx). Still get the
    // message out on stderr rather than losing it.
    console.warn(message);
  }
  state.warnedCatalogMetadataMissing = true;
}

// Clears the degraded-catalog dedup so the next genuine degradation re-warns.
export function resetCatalogMetadataWarning(state: KimiRuntimeState): void {
  state.warnedCatalogMetadataMissing = false;
}

// The extension-facing refreshModels hook (R-C1): pi.registerProvider's
// ProviderConfigInput.refreshModels returns the live override model list
// directly (the composer publishes it into the in-memory catalog via its own
// {update} wrapper); THIS function additionally calls context.publish
// ourselves for store persistence (R-C2 — the composer's wrapper never
// does). Runs once per phase of Models.refresh() (offline restore, then
// online) — see §6 "two invocations per network refresh".

// A deliberate catalog-refresh failure. Thrown (never returned as cachedModels)
// on the transient-failure branches so pi-ai records the error against the
// provider — surfacing the /model panel's "Could not refresh…; showing cached
// models" line — after a checkedAt bump has already been persisted (which stops
// the refetch storm the freshness gate otherwise never trips during an outage).
// A subclass so the network catch can re-throw a failure raised inside its own
// try (the 401-no-rotate branch) instead of double-handling it as a network error.
class CatalogRefreshError extends Error {}

export function createKimiRefreshModels(
  state: KimiRuntimeState,
): (context: RefreshModelsContext) => Promise<ProviderModelConfig[]> {
  return async (context: RefreshModelsContext): Promise<ProviderModelConfig[]> => {
    if (!state.nativeSnapshot) return [];
    const nativeSnapshot = state.nativeSnapshot;
    const reasoningMap = state.config.model.reasoningMap;

    // Transient-failure exit: persist a metadata-only checkedAt bump that keeps
    // the last valid snapshot (mirror the 304 branch, §6 "keep the last valid
    // snapshot"), then return the error for the caller to `throw`. The publish
    // is awaited before the throw so the bump is durable. Callers write
    // `throw await failRefresh(...)` so control flow terminates unambiguously.
    // Never used on a successful or authoritative-empty response (those own
    // their own persistence).
    const failRefresh = async (message: string): Promise<CatalogRefreshError> => {
      await context.publish({
        persist: { ...(context.stored ?? { models: [] }), checkedAt: Date.now() },
      });
      return new CatalogRefreshError(message);
    };

    // Step 2: restore from context.stored, every phase.
    const validStored = context.stored ? context.stored.models.filter(isCompatibleStoredModel) : [];
    const cachedExtras = validStored.length ? storedModelsToExtras(validStored) : {};
    const cachedModels = buildOverrideModels(nativeSnapshot, cachedExtras, reasoningMap);
    applyKimiCatalogExtras(state, cachedExtras, validStored.length ? "cached" : "native");

    // Step 3: offline phase — no fetch, no persist.
    if (!context.allowNetwork) return cachedModels;

    // Step 4a: freshness gate (force bypasses).
    if (
      !context.force &&
      context.stored?.checkedAt !== undefined &&
      Date.now() - context.stored.checkedAt < CATALOG_FRESHNESS_TTL_MS
    ) {
      return cachedModels;
    }

    // Step 4b: credential -> bearer. No token means we cannot authenticate;
    // baseline preserved (never a forced OAuth refresh here — §6).
    const token = tokenFromCredential(context.credential);
    if (!token) return cachedModels;

    // Step 4c: URL guard — only the official catalog endpoint is trusted as
    // an entitlement source.
    const url = getModelsUrl();
    if (!isOfficialKimiModelsUrl(url)) return cachedModels;

    // Step 4d: conditional fetch, combined-signal timeout. The deadline is
    // shared across the initial attempt and the Step 5 401-forced-refresh
    // retry below (mirrors src/usage.ts's fetchKimiUsageSnapshot template) —
    // a retry must stay bounded by CATALOG_TIMEOUT_MS too, not just by
    // context.signal, or a hanging retry would outlive the intended budget.
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), CATALOG_TIMEOUT_MS);
    timeout.unref?.();
    const signal = AbortSignal.any([context.signal, timeoutController.signal]);
    const identity = resolveKimiIdentityHeaders(state.config.provider.identityHeaders, "catalog");
    const doFetch = (bearer: string): Promise<Response> => {
      const headers: Record<string, string> = {
        ...identity,
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
      };
      if (!context.force) {
        if (context.stored?.etag) {
          headers["If-None-Match"] = context.stored.etag;
        } else if (context.stored?.lastModified !== undefined) {
          headers["If-Modified-Since"] = new Date(context.stored.lastModified).toUTCString();
        }
      }
      return fetch(url, { signal, headers });
    };

    let response: Response;
    try {
      response = await doFetch(token);

      // Step 5 (WS-D item 3): catalog 401 ONLY is a refreshable auth error.
      // 402/403 stay auth-class without a refresh (classifyKimiResponseError)
      // and fall straight through to the generic !response.ok branch below,
      // unchanged. quota-429 is likewise untouched by this branch.
      if (response.status === 401) {
        // The 401 body must never be left dangling, whether or not a
        // refresh is even attempted below.
        await drainResponseBody(response);
        const refreshed = await forceRefreshKimiAuth(state.modelRegistry, token, {
          signal,
        });
        // forceRefreshKimiAuth already returns null unless the store
        // rotated to a token DIFFERENT from the rejected one, so "retry only
        // if the credential differs" is enforced by its contract — no extra
        // comparison needed here.
        // Persist + throw (CatalogRefreshError, re-thrown by the catch below).
        if (!refreshed) {
          throw await failRefresh(
            "kimi catalog refresh: authentication could not be refreshed (HTTP 401)",
          );
        }
        response = await doFetch(refreshed);
      }
    } catch (error) {
      // A deliberate failRefresh (e.g. the 401-no-rotate branch above) already
      // persisted its checkedAt bump — re-throw it unchanged rather than
      // double-handling it as a network error.
      if (error instanceof CatalogRefreshError) throw error;
      // Caller cancellation (context.signal aborted — /reload, shutdown) is not a
      // refresh failure: there is no refetch storm to stop and no error worth
      // surfacing, so keep the cached snapshot silently, no persist. A timeout
      // (our own CATALOG_TIMEOUT_MS controller, context.signal NOT aborted) or a
      // genuine network throw does warrant the persist + throw.
      if (context.signal.aborted) return cachedModels;
      throw await failRefresh("kimi catalog refresh failed: network error or timeout");
    } finally {
      clearTimeout(timeout);
    }

    // Step 4e: outcomes.
    if (response.status === 304) {
      if (context.stored) {
        await context.publish({ persist: { ...context.stored, checkedAt: Date.now() } });
      }
      state.catalogSource = "cached";
      return cachedModels;
    }

    if (!response.ok) {
      await drainResponseBody(response);
      // 5xx / 429 / 403 / 402 (and any non-401 error): persist the bump + throw.
      throw await failRefresh(`kimi catalog refresh failed: HTTP ${response.status}`);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      // Body-read failure (abort mid-body, truncated or non-JSON payload) is
      // a failure, not an authoritative empty catalog: persist the bump + throw
      // rather than persisting an empty catalog over the last valid snapshot
      // (§6). A well-formed 200 whose JSON merely has an unexpected shape still
      // parses to empty below — that one is an authoritative server answer.
      throw await failRefresh("kimi catalog refresh: catalog response was not JSON");
    }
    const extras = parseCatalogResponse(json);
    const etag = response.headers.get("etag");
    const lastModifiedHeader = response.headers.get("last-modified");
    const lastModified = lastModifiedHeader ? Date.parse(lastModifiedHeader) : Number.NaN;

    const nativeShaped = nativeSnapshot.map((m) =>
      applyKimiOAuthExtrasToModel(m, getKimiModelMetadata(extras, m.id), reasoningMap),
    );

    await context.publish({
      persist: {
        models: nativeShaped,
        ...(etag ? { etag } : {}),
        ...(Number.isFinite(lastModified) ? { lastModified } : {}),
        checkedAt: Date.now(),
      },
      update: () => applyKimiCatalogExtras(state, extras, "live"),
    });

    // Best-effort diagnostic, AFTER the durable publish so it can never block
    // persistence. Response-level: this branch is only reached on a 200 whose
    // body parsed as JSON (every auth/network failure returned cachedModels
    // earlier), so an empty catalog here is NOT an auth failure — the server
    // answered fine and simply carried no recognizable models. The consequence
    // is response-wide, not thinking-specific: model names, context windows,
    // and the available-model list fall back to built-in defaults. Effort dials
    // are untouched, because the override list is rebuilt from the native
    // snapshot (buildOverrideModels/cloneModelForOverride) and never strips a
    // native thinking map, so there is no reasoning-model gate here.
    if (catalogHasAnyModelMetadata(extras)) {
      // Populated (healthy, or entitlement omitting un-entitled models): clear
      // the dedup so a later degradation re-announces.
      resetCatalogMetadataWarning(state);
    } else {
      // Empty catalog on an otherwise-successful fetch: announce once (deduped).
      notifyCatalogMetadataMissing(state);
    }

    return buildOverrideModels(nativeSnapshot, extras, reasoningMap);
  };
}
