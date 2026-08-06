// Canonical Kimi auth resolution, driven through Pi's
// ModelRegistry.getProviderAuth (fork-only signature — gated at extension
// activation by assertKimiForkCapabilities, src/fork-capabilities.ts). The
// package never reads or writes auth.json, never locks a credential file,
// and never coordinates refresh concurrency itself: Pi's CredentialStore
// owns both the read-refresh-write transaction and its cross-process lock
// (plan §7 WS-D, PR 3).

import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import { PROVIDER_ID, RETRYABLE_REFRESH_STATUSES } from "./constants.ts";

export type KimiAuthPurpose = "chat-upload" | "usage" | "subscription-tool";

export interface KimiResolvedAuth {
  /** headers.Authorization with the "Bearer " prefix stripped. */
  bearer?: string;
  /** auth.apiKey, verbatim. */
  apiKey?: string;
  /** bearer ?? apiKey — the value to send as `Authorization: Bearer <token>`. */
  token: string;
  baseUrl?: string;
  env?: Record<string, string>;
  /** Human-readable auth-source label from AuthResult.source, e.g. "OAuth". */
  source?: string;
}

export const KIMI_LOGIN_REQUIRED_MESSAGE =
  "Kimi Code authorization is no longer valid. Sign in again with /login kimi-coding.";

export class KimiLoginRequiredError extends Error {
  constructor(message: string = KIMI_LOGIN_REQUIRED_MESSAGE) {
    super(message);
    this.name = "KimiLoginRequiredError";
  }
}

// Only the surface this module needs, so tests can inject a minimal fake
// without constructing a real ModelRegistry.
export type KimiAuthRegistry = Pick<ModelRegistry, "getProviderAuth">;

/**
 * Strips a leading "Bearer " (case-insensitive) from an Authorization header
 * value. Returns undefined for anything falsy or blank so callers can `??`
 * straight into an apiKey fallback.
 */
export function stripBearer(value: string | null | undefined): string | undefined {
  return value?.replace(/^Bearer\s+/i, "").trim() || undefined;
}

/**
 * Resolves Kimi auth for one of three call-site purposes through Pi's
 * canonical provider-auth resolution. Reads only the NESTED AuthResult shape
 * (auth.headers?.Authorization, auth.apiKey) — never a flat `.access`/`.apiKey`
 * (§4.3). Returns null when there is no registry (bare pre-session callers,
 * WS-P) or nothing is resolved (render "missing credentials, run /login
 * kimi-coding" at the call site).
 */
export async function resolveKimiAuth(
  registry: KimiAuthRegistry | undefined,
  purpose: KimiAuthPurpose,
  opts: { signal?: AbortSignal } = {},
): Promise<KimiResolvedAuth | null> {
  const result = await registry?.getProviderAuth(PROVIDER_ID, { signal: opts.signal });
  if (!result) return null;

  const bearer = stripBearer(result.auth.headers?.Authorization);
  const apiKey = result.auth.apiKey;
  const baseUrl = result.auth.baseUrl;
  const env = result.env;
  const source = result.source;

  if (purpose === "subscription-tool") {
    // Moonshot tools (search/fetch/datasource) are subscription-gated on the
    // server side and reject a plain API key; fail fast with an actionable
    // message instead of forwarding a request the server will bounce (WS-D
    // item 2).
    if (bearer) return { bearer, apiKey, token: bearer, baseUrl, env, source };
    if (apiKey) {
      throw new Error(
        "Kimi tools require an OAuth subscription; a stored API key is not supported — " +
          "sign in with /login kimi-coding.",
      );
    }
    return null;
  }

  const token = bearer ?? apiKey;
  if (!token) return null;
  return { bearer, apiKey, token, baseUrl, env, source };
}

/**
 * Forces exactly one OAuth refresh via Pi's `getProviderAuth(..., {
 * forceOAuthRefresh: true, rejectedAccessToken })`. Never writes credentials
 * itself — Pi's CredentialStore.modify owns the read-refresh-write
 * transaction and its lock, so concurrent 401s collapse into one refresh:
 * whichever caller's `rejectedAccessToken` still matches the stored token
 * refreshes; the rest short-circuit onto the already-rotated credential.
 *
 * `rejectedToken` MUST be the exact stripped token the server rejected (never
 * the "Bearer …" string, never empty) — passed together with
 * `forceOAuthRefresh: true` (rejectedAccessToken alone rejects with code
 * "auth", fork resolve.js:32-34).
 *
 * Returns the new token only if it differs from `rejectedToken`; null
 * otherwise (no registry, empty rejectedToken, refresh failed, or the store
 * still holds the same token) — callers must not retry on null.
 */
export async function forceRefreshKimiAuth(
  registry: KimiAuthRegistry | undefined,
  rejectedToken: string,
  opts: { signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!registry || !rejectedToken) return null;
  try {
    const result = await registry.getProviderAuth(PROVIDER_ID, {
      forceOAuthRefresh: true,
      rejectedAccessToken: rejectedToken,
      signal: opts.signal,
    });
    const newToken = stripBearer(result?.auth.headers?.Authorization) ?? result?.auth.apiKey;
    if (!newToken || newToken === rejectedToken) return null;
    return newToken;
  } catch (error) {
    if (opts.signal?.aborted) return null;
    console.error("[kimi-coding] forced auth refresh failed:", error);
    return null;
  }
}

// =============================================================================
// Response-error classification
// =============================================================================
// Kimi/Moonshot error bodies nest their `error.type` inconsistently across
// endpoints: {error:{type}}, {type} directly, and occasionally a doubly
// nested {error:{error:{type}}}. Walk all three shapes; message wording is
// ignored (varies by account state, §4.4).

export type KimiErrorClass =
  | "auth-refresh" // 401: force refresh + retry once
  | "auth-no-refresh" // 402, 403: auth-class, DO NOT refresh
  | "quota-exhausted" // 429 with Moonshot quota shape: deterministic, never retry
  | "retryable" // other 429 / 5xx per RETRYABLE_REFRESH_STATUSES
  | "other";

export class KimiQuotaExhaustedError extends Error {
  constructor(message = "Kimi Code quota exhausted for the current billing period.") {
    super(message);
    this.name = "KimiQuotaExhaustedError";
  }
}

const QUOTA_ERROR_TYPE = "exceeded_current_quota_error";

function errorTypeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  return typeof record.type === "string" ? record.type : undefined;
}

function isQuotaExhaustedBody(parsedBody: unknown): boolean {
  if (typeof parsedBody !== "object" || parsedBody === null) return false;
  const record = parsedBody as Record<string, unknown>;
  if (errorTypeOf(record) === QUOTA_ERROR_TYPE) return true; // {type}
  const error = record.error;
  if (errorTypeOf(error) === QUOTA_ERROR_TYPE) return true; // {error:{type}}
  if (typeof error === "object" && error !== null) {
    if (errorTypeOf((error as Record<string, unknown>).error) === QUOTA_ERROR_TYPE) return true; // {error:{error:{type}}}
  }
  return false;
}

export function classifyKimiResponseError(status: number, parsedBody: unknown): KimiErrorClass {
  if (status === 401) return "auth-refresh";
  if (status === 402 || status === 403) return "auth-no-refresh";
  if (status === 429) return isQuotaExhaustedBody(parsedBody) ? "quota-exhausted" : "retryable";
  if (RETRYABLE_REFRESH_STATUSES.has(status)) return "retryable";
  return "other";
}

// Consumes (or cancels) a response body that will never be read again, so a
// 401/402/403/quota-exhausted response never leaves a dangling stream behind
// before a caller retries or throws. Returns the drained text when it was
// actually read (never when only cancelled), so a caller that needs the real
// reason (e.g. tools/common.ts's auth-no-refresh 402/403 handling) can still
// surface it.
export async function drainResponseBody(response: Response): Promise<string | undefined> {
  if (response.bodyUsed) return undefined;
  try {
    return await response.text();
  } catch {
    try {
      response.body?.cancel();
    } catch {
      // Best-effort: the response is being discarded either way.
    }
    return undefined;
  }
}

// =============================================================================
// Stream-event auth-error detection (moved from oauth.ts, plan PR 3 Slice 4)
// =============================================================================
// Stream events/thrown exceptions are not HTTP responses, so they cannot go
// through classifyKimiResponseError above; this pattern-matches the error
// message pi-ai surfaces for a 401 on the streaming path.

export function isKimiAuthErrorMessage(message: unknown): boolean {
  const text = String(message ?? "").toLowerCase();
  const isMembershipPermissionError =
    text.includes("current subscription does not have access to k3") ||
    text.includes("current plan supports only kimi-k3 up to 256k context") ||
    text.includes("current subscription does not have access to kimi-for-coding-highspeed");
  if (isMembershipPermissionError) return false;
  return (
    /\b401\b/.test(text) ||
    text.includes("unauthorized") ||
    text.includes("incorrect api key") ||
    text.includes("invalid api key") ||
    // Kimi's production 401 body: "The API Key appears to be invalid or may
    // have expired..." with type "invalid_authentication_error". Neither
    // contains the substrings above, so without these the digit fallback is
    // the only match and vanishes when a transport strips the status prefix.
    text.includes("api key appears to be invalid") ||
    text.includes("invalid_authentication_error")
  );
}
