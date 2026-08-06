import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

import {
  KIMI_LOGIN_REQUIRED_MESSAGE,
  type KimiAuthRegistry,
  KimiQuotaExhaustedError,
  classifyKimiResponseError,
  drainResponseBody,
  forceRefreshKimiAuth,
  resolveKimiAuth,
  stripBearer,
} from "../auth.ts";
import type { KimiServiceConfig } from "../config.ts";
import { getBaseUrl } from "../constants.ts";
import { resolveKimiIdentityHeaders } from "../device.ts";
import { DEFAULT_IDENTITY_MODE, type IdentityMode, type RequestClass } from "../identity-modes.ts";

export const KIMI_TOOL_TIMEOUT_MS = 180_000;

export interface KimiToolDeps {
  fetch: typeof fetch;
  // Test-isolation escape hatch only (WS-G item 1): when injected, it wins
  // over every ctx/service-driven resolution in resolveToolAuth below.
  // Production never injects these — auth flows through ctx at execute time.
  getAccessToken?: () => Promise<string | null>;
  refreshAccessToken?: (currentToken: string) => Promise<string | null>;
}

export interface BuildKimiToolOptions {
  deps?: Partial<KimiToolDeps>;
  defaultCollapsed?: boolean;
  /**
   * Threaded from KimiRuntimeState.modelRegistry (index.ts). Build-time
   * fallback for the default/no-ctx auth path only — production auth
   * resolution flows through the tool's live `ctx` argument at execute time
   * (WS-G item 1), which wins whenever it is present.
   */
  registry?: KimiAuthRegistry;
  /**
   * D5 identity mode for the tool's request class (from
   * state.config.provider.identityHeaders). Omitted → kimi-code-compatible.
   */
  identityHeaders?: IdentityMode;
  /** [services] config for this tool (plan PR 7, WS-G/WS-H): per-service
   * baseUrl override and authRef. Omitted → default base + default auth. */
  service?: KimiServiceConfig;
}

export function buildKimiToolDeps(options: BuildKimiToolOptions = {}): KimiToolDeps {
  return {
    fetch: options.deps?.fetch ?? fetch,
    getAccessToken: options.deps?.getAccessToken,
    refreshAccessToken: options.deps?.refreshAccessToken,
  };
}

export interface ResolvedKimiToolAuth {
  token: string;
  /** Already trailing-slash-stripped; append `/search` or `/fetch` directly. */
  base: string;
  /**
   * Absent ⇒ this token cannot be provider-refreshed (an env/named authRef
   * override, or no registry available): a 401 on this path is an
   * actionable error, never a forced-refresh retry.
   */
  refresh?: (currentToken: string) => Promise<string | null>;
}

/**
 * Resolves a Moonshot tool's auth + base URL for one call (WS-G item 1):
 * default = the provider OAuth bearer via the `subscription-tool` purpose
 * (bearer-only — a stored apiKey-only credential throws the actionable
 * "OAuth subscription required" message, caught below); `service.authRef`
 * opts into an explicit override (`env:VAR` or a named Pi credential),
 * neither of which is provider-refreshable, since the tool does not own
 * that credential. `deps.getAccessToken`, when injected, wins over all of
 * this — the test-isolation escape hatch existing fixtures rely on.
 */
export async function resolveToolAuth(
  deps: KimiToolDeps,
  registry: KimiAuthRegistry | undefined,
  service: KimiServiceConfig | undefined,
): Promise<ResolvedKimiToolAuth | { error: string }> {
  const base = service?.baseUrl ? service.baseUrl.replace(/\/+$/, "") : getKimiBaseV1();

  if (deps.getAccessToken) {
    try {
      const token = await deps.getAccessToken();
      if (!token) {
        return { error: "Missing Kimi Code OAuth credentials. Run /login kimi-coding first." };
      }
      return { token, base, refresh: deps.refreshAccessToken };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  const authRef = service?.authRef;
  if (authRef?.startsWith("env:")) {
    const varName = authRef.slice("env:".length);
    const token = process.env[varName];
    if (!token) {
      return {
        error: `Missing environment variable ${varName} for the configured Kimi service authRef.`,
      };
    }
    return { token, base };
  }

  if (authRef) {
    const result = await registry?.getProviderAuth(authRef);
    const token = stripBearer(result?.auth.headers?.Authorization) ?? result?.auth.apiKey;
    if (!token) {
      return {
        error:
          `Missing credentials for Kimi service authRef "${authRef}". ` +
          `Configure it via Pi's provider auth (e.g. /login ${authRef}).`,
      };
    }
    return { token, base };
  }

  try {
    const resolved = await resolveKimiAuth(registry, "subscription-tool");
    if (!resolved) {
      return { error: "Missing Kimi Code OAuth credentials. Run /login kimi-coding first." };
    }
    return {
      token: resolved.token,
      base,
      refresh: (rejectedToken) => forceRefreshKimiAuth(registry, rejectedToken),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function buildTimeoutSignal(signal: AbortSignal | undefined): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), KIMI_TOOL_TIMEOUT_MS);
  const abort = () => controller.abort();
  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener("abort", abort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    },
  };
}

export function getKimiBaseV1(): string {
  const base = getBaseUrl().replace(/\/+$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

// X-Msh-Tool-Call-Id is the datasource tool-call protocol header, NOT identity —
// it is always sent regardless of mode. The D5 identity set (UA / X-Msh-*) rides
// on top per (mode, requestClass).
export function buildHeaders(
  mode: IdentityMode | undefined,
  requestClass: RequestClass,
  accessToken: string,
  toolCallId: string,
): Record<string, string> {
  return {
    ...resolveKimiIdentityHeaders(mode ?? DEFAULT_IDENTITY_MODE, requestClass),
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "X-Msh-Tool-Call-Id": toolCallId,
  };
}

export function errorResult<T>(message: string): AgentToolResult<T> {
  return {
    content: [{ type: "text", text: message }],
    details: undefined as T,
  };
}

export async function readErrorBody(response: Response): Promise<string> {
  return response.text().catch(() => "");
}

async function parseJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.clone().json();
  } catch {
    return undefined;
  }
}

/**
 * Shared 401-recovery + response classification for the Moonshot tools
 * (search/fetch/datasource): 401 forces exactly one refresh and retries
 * once — but only when `refresh` is supplied; 402/403 are auth-class but
 * never refresh; a Moonshot quota-exhausted 429 throws deterministically and
 * never retries; anything else (including a generic 429) is returned to the
 * caller untouched (WS-D item 3/5). `refresh` is absent for an env/named
 * [services] authRef override (plan PR 7, WS-G item 1) — that credential is
 * not owned by this package, so a 401 there is an actionable error, never a
 * forced-refresh attempt.
 */
export async function fetchWithAuthRetry(
  accessToken: string,
  request: (token: string) => Promise<Response>,
  refresh?: (currentToken: string) => Promise<string | null>,
): Promise<Response> {
  const response = await request(accessToken);
  // Only classify a 429's body — every other status's class is determined by
  // the status code alone, so parsing (a clone + json()) would be wasted work.
  const parsedBody = response.status === 429 ? await parseJsonBody(response) : undefined;

  switch (classifyKimiResponseError(response.status, parsedBody)) {
    case "quota-exhausted":
      await drainResponseBody(response);
      throw new KimiQuotaExhaustedError();

    case "auth-no-refresh": {
      // 402/403 are classified auth-class (never refreshed) per the classifier
      // contract, but the status alone does not mean the credential itself is
      // bad — Moonshot also returns 403 for non-auth request-level refusals
      // (e.g. a content-safety block on moonshot_fetch). Keep the classifier's
      // "do not refresh" verdict, but lead with the real body instead of
      // always claiming a login problem; /login kimi-coding is offered as a
      // fallback, not the diagnosis.
      const bodyText = await drainResponseBody(response);
      throw new Error(
        `Kimi Code rejected the request (${response.status}${bodyText ? `: ${bodyText}` : ""}). ` +
          "If this is unexpected, sign in again with /login kimi-coding.",
      );
    }

    case "auth-refresh": {
      await drainResponseBody(response);
      if (!refresh) {
        throw new Error(KIMI_LOGIN_REQUIRED_MESSAGE);
      }
      const refreshed = await refresh(accessToken);
      if (!refreshed || refreshed === accessToken) {
        throw new Error(KIMI_LOGIN_REQUIRED_MESSAGE);
      }
      const retried = await request(refreshed);
      // A second 401 after a forced refresh means the credential itself is
      // unrecoverable (upstream contract: refresh once, retry once, second
      // 401 => login-required). Surface the actionable message, never the
      // raw retry body — echoing it back would just repeat the same dead end.
      if (classifyKimiResponseError(retried.status, undefined) === "auth-refresh") {
        await drainResponseBody(retried);
        throw new Error(KIMI_LOGIN_REQUIRED_MESSAGE);
      }
      return retried;
    }

    default:
      return response;
  }
}

export function textComponent(text: string) {
  return {
    render: (width: number) => text.split("\n").map((line) => truncateToWidth(line, width, "…")),
    invalidate: () => {},
  };
}

export function firstText(result: AgentToolResult<unknown>): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

export function shouldCollapse(defaultCollapsed: boolean, expanded: boolean | undefined): boolean {
  return defaultCollapsed && expanded !== true;
}
