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
} from "../auth.ts";
import { getBaseUrl } from "../constants.ts";
import { resolveKimiIdentityHeaders } from "../device.ts";
import { DEFAULT_IDENTITY_MODE, type IdentityMode, type RequestClass } from "../identity-modes.ts";

export const KIMI_TOOL_TIMEOUT_MS = 180_000;

export interface KimiToolDeps {
  fetch: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  refreshAccessToken: (currentToken: string) => Promise<string | null>;
}

export interface BuildKimiToolOptions {
  deps?: Partial<KimiToolDeps>;
  defaultCollapsed?: boolean;
  /** Threaded from KimiRuntimeState.modelRegistry (index.ts). */
  registry?: KimiAuthRegistry;
  /**
   * D5 identity mode for the tool's request class (from
   * state.config.provider.identityHeaders). Omitted → kimi-code-compatible.
   */
  identityHeaders?: IdentityMode;
}

function defaultGetAccessToken(
  registry: KimiAuthRegistry | undefined,
): () => Promise<string | null> {
  return async () => {
    const resolved = await resolveKimiAuth(registry, "subscription-tool");
    return resolved?.token ?? null;
  };
}

export function buildKimiToolDeps(options: BuildKimiToolOptions = {}): KimiToolDeps {
  return {
    fetch: options.deps?.fetch ?? fetch,
    getAccessToken: options.deps?.getAccessToken ?? defaultGetAccessToken(options.registry),
    refreshAccessToken:
      options.deps?.refreshAccessToken ??
      ((token) => forceRefreshKimiAuth(options.registry, token)),
  };
}

/**
 * Resolves the subscription-tool access token for a tool's `execute`,
 * turning resolveKimiAuth's thrown "OAuth subscription required" error (WS-D
 * item 2) into the same actionable error-result shape as a missing token,
 * instead of letting it escape execute() uncaught.
 */
export async function resolveKimiToolAccessToken(
  deps: KimiToolDeps,
): Promise<{ token: string } | { error: string }> {
  try {
    const token = await deps.getAccessToken();
    if (!token) {
      return { error: "Missing Kimi Code OAuth credentials. Run /login kimi-coding first." };
    }
    return { token };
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

export function getKimiDatasourceUrl(): string {
  const explicit = process.env.KIMI_DATASOURCE_API_URL?.trim();
  if (explicit) return explicit;
  return `${getKimiBaseV1()}/tools`;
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
 * once; 402/403 are auth-class but never refresh; a Moonshot quota-exhausted
 * 429 throws deterministically and never retries; anything else (including a
 * generic 429) is returned to the caller untouched (WS-D item 3/5).
 */
export async function fetchWithAuthRetry(
  deps: KimiToolDeps,
  accessToken: string,
  request: (token: string) => Promise<Response>,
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
      const refreshed = await deps.refreshAccessToken(accessToken);
      if (!refreshed || refreshed === accessToken) {
        throw new Error(KIMI_LOGIN_REQUIRED_MESSAGE);
      }
      return request(refreshed);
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
