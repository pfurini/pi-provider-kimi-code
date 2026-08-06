// Module-level constants and env-driven configuration shared across the
// provider's modules. Anything env-dependent that we read once at module load
// time lives here; helpers that need to be evaluated per request go in env.ts
// (not yet split).

import os from "node:os";
import { join } from "node:path";

import { createKimiUserAgent } from "#oauth-identity";

export const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
export const DEFAULT_OAUTH_HOST = "https://auth.kimi.com";

// Server-advertised per-model wire protocol (§4.4 catalog field,
// KimiModelMetadata.protocol / metadata.protocol) — unrelated to the removed
// `protocol` config key (plan PR 7, WS-H). Still used by catalog.ts/models.ts
// to read/compare that catalog field. The catalog server sends "kimi" |
// "anthropic" (absent ⇒ "kimi", kimi-code managed-kimi-code.ts:16-20) — there
// is no "openai" wire protocol; that value was a package-invented literal
// that never matched a real response (companion follow-up). A legacy
// persisted `wireProtocol: "openai"` (written by prior package versions) is
// healed read-side by normalizeWireProtocol in catalog.ts.
export type KimiWireProtocol = "kimi" | "anthropic";

// The single base URL this package's own request paths target: the coding
// endpoint, openai-completions-shaped (/coding/v1). Native mode never reads
// this — it reuses Pi's own kimi-coding provider's baseUrl untouched; this is
// for kimi-override registration, catalog discovery, usage, uploads, and the
// Moonshot tools.
export function getDefaultBaseUrl(): string {
  return "https://api.kimi.com/coding/v1";
}

// Canonical Pi wire APIs this package registers models under — native Kimi
// models always carry NATIVE_KIMI_API; the kimi-override transport always
// carries OVERRIDE_KIMI_API (never a module-global protocol flag, never a
// custom "kimi-*" id — WS-A item 1). Named here so the registration site
// (index.ts) and the assertion/override-model site (index.ts, src/models.ts)
// can't drift apart.
export const NATIVE_KIMI_API = "anthropic-messages";
export const OVERRIDE_KIMI_API = "openai-completions";

export const PROVIDER_VERSION = "0.7.0";

// Upstream kimi-code CLI version — used in User-Agent and X-Msh-Version
// headers to match the official client's identity. Derived from the vendored
// checkout's apps/kimi-code/package.json by scripts/sync-upstream.mjs at the
// manifest pin (vendor/manifest.json); do not hand-edit — run the sync script.
export const KIMI_UPSTREAM_VERSION = "0.33.0";
// Built through the vendored createKimiUserAgent so the `<product>/<version>`
// format knowledge lives in one place (the vendored builder), shared with the
// Pi UA in identity-modes.ts. Yields "kimi-code-cli/0.33.0".
export const KIMI_CODE_USER_AGENT = createKimiUserAgent({
  productName: "kimi-code-cli",
  version: KIMI_UPSTREAM_VERSION,
});
export const KIMI_PLATFORM = "kimi_code_cli";

export function getKimiCodeHome(): string {
  const value = process.env.KIMI_CODE_HOME?.trim();
  return value || join(os.homedir(), ".kimi-code");
}

export const DEFAULT_KIMI_MODEL_INPUT = ["text", "image"] as const;

export const RETRYABLE_REFRESH_STATUSES = new Set([429, 500, 502, 503, 504]);

export const PROVIDER_ID = "kimi-coding";

export function getOAuthHost(): string {
  const value =
    process.env.KIMI_CODE_OAUTH_HOST || process.env.KIMI_OAUTH_HOST || DEFAULT_OAUTH_HOST;
  return value.trim() || DEFAULT_OAUTH_HOST;
}

export function getBaseUrl(): string {
  const defaultBaseUrl = getDefaultBaseUrl();
  const value = process.env.KIMI_CODE_BASE_URL || process.env.KIMI_BASE_URL || defaultBaseUrl;
  return value.trim() || defaultBaseUrl;
}
