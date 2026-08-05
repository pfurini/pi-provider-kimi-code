// Canonical Kimi auth resolution, driven through Pi's
// ModelRegistry.getProviderAuth (fork-only signature — gated at extension
// activation by assertKimiForkCapabilities, src/fork-capabilities.ts). The
// package never reads or writes auth.json, never locks a credential file,
// and never coordinates refresh concurrency itself: Pi's CredentialStore
// owns both the read-refresh-write transaction and its cross-process lock
// (plan §7 WS-D, PR 3).

import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import { PROVIDER_ID } from "./constants.ts";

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
