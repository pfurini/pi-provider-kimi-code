// Catalog I/O: discovery against the server's GET {base}/v1/models endpoint
// and the URL helpers that target it. Split out of models.ts so the catalog
// fetch (WS-C, PR 8 builds on this) is isolated from the pure model-building,
// snapshot, and override-merge logic that stays in models.ts.

import type { KimiModelMetadata, KimiOAuthExtras } from "./models.ts";
import { KIMI_CODING_MODEL_ID, KIMI_MODEL_CATALOG_VERSION } from "./models.ts";

import { type KimiWireProtocol, getBaseUrl } from "./constants.ts";
import { resolveKimiIdentityHeaders } from "./device.ts";
import { DEFAULT_IDENTITY_MODE, type IdentityMode } from "./identity-modes.ts";
import { drainResponseBody } from "./auth.ts";

const DEFAULT_DISCOVERY_TIMEOUT_MS = 2500;

export interface DiscoverKimiModelMetadataOptions {
  timeoutMs?: number;
  // 401 recovery for runtime callers (extension startup, settings menu):
  // bound to forceRefreshKimiAuth(state.modelRegistry, ...) by the caller
  // (index.ts, plan PR 3). Pi's CredentialStore owns refresh concurrency —
  // this module never holds a lock, so there is nothing this callback could
  // re-enter.
  refreshAccessToken?: (currentToken: string) => Promise<string | null>;
  // D5 catalog-class identity mode (from state.config.provider.identityHeaders).
  // Omitted → kimi-code-compatible (the pre-PR-4 wire behavior).
  identityHeaders?: IdentityMode;
}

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
  if (model.protocol === "openai" || model.protocol === "anthropic") {
    metadata.protocol = model.protocol;
  }
  Object.assign(metadata, parseThinkEfforts(model.think_efforts));
  return metadata;
}

export function buildModelsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function getModelsUrl(protocol?: KimiWireProtocol): string {
  return buildModelsUrl(getBaseUrl(protocol));
}

export function isOfficialKimiModelsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://api.kimi.com" && parsed.pathname === "/coding/v1/models";
  } catch {
    return false;
  }
}

export async function discoverKimiModelMetadata(
  accessToken: string,
  protocol?: KimiWireProtocol,
  options: DiscoverKimiModelMetadataOptions = {},
): Promise<KimiOAuthExtras> {
  if (!accessToken) return {};
  const modelsUrl = getModelsUrl(protocol);
  if (!isOfficialKimiModelsUrl(modelsUrl)) return {};
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs).unref() : undefined;
  const identity = resolveKimiIdentityHeaders(
    options.identityHeaders ?? DEFAULT_IDENTITY_MODE,
    "catalog",
  );
  const requestModels = (token: string, signal: AbortSignal) =>
    fetch(modelsUrl, {
      signal,
      headers: {
        ...identity,
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
  try {
    let response = await requestModels(accessToken, controller.signal);
    if (response.status === 401) {
      // Drain before the forced refresh + retry (or before falling through
      // to `!response.ok`), whether or not a refresh callback was supplied
      // — the 401 body must never be left dangling either way (WS-D item 3).
      await drainResponseBody(response);
      if (options.refreshAccessToken) {
        const refreshed = await options.refreshAccessToken(accessToken);
        if (refreshed && refreshed !== accessToken) {
          const retryController = new AbortController();
          const retryTimeout =
            timeoutMs > 0
              ? setTimeout(() => retryController.abort(), timeoutMs).unref()
              : undefined;
          try {
            response = await requestModels(refreshed, retryController.signal);
          } finally {
            if (retryTimeout) clearTimeout(retryTimeout);
          }
        }
      }
    }
    if (!response.ok) return {};
    const json = (await response.json()) as { data?: unknown };
    const list = Array.isArray(json.data) ? (json.data as KimiServerModel[]) : [];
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
  } catch {
    return {};
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
