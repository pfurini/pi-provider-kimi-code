import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

import {
  KIMI_LOGIN_REQUIRED_MESSAGE,
  type KimiAuthRegistry,
  KimiQuotaExhaustedError,
  classifyKimiResponseError,
  forceRefreshKimiAuth,
  resolveKimiAuth,
} from "../auth.ts";
import { getBaseUrl } from "../constants.ts";
import { getKimiProviderHeaders } from "../device.ts";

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

export function buildHeaders(accessToken: string, toolCallId: string): Record<string, string> {
  return {
    ...getKimiProviderHeaders(),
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

// Consumes (or cancels) a response body that will never be read again, so a
// 401/402/403/quota-exhausted response never leaves a dangling stream behind
// before this helper retries or throws. Returns the drained text when it was
// actually read (never when only cancelled), so a caller that needs the real
// reason (auth-no-refresh — see below) can still surface it.
async function drainResponseBody(response: Response): Promise<string | undefined> {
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

  if (response.status === 429) {
    const parsedBody = await parseJsonBody(response);
    if (classifyKimiResponseError(429, parsedBody) === "quota-exhausted") {
      await drainResponseBody(response);
      throw new KimiQuotaExhaustedError();
    }
    return response;
  }

  const errorClass = classifyKimiResponseError(response.status, undefined);
  if (errorClass !== "auth-refresh" && errorClass !== "auth-no-refresh") return response;

  const bodyText = await drainResponseBody(response);
  if (errorClass === "auth-no-refresh") {
    // 402/403 are classified auth-class (never refreshed) per the classifier
    // contract, but the status alone does not mean the credential itself is
    // bad — Moonshot also returns 403 for non-auth request-level refusals
    // (e.g. a content-safety block on moonshot_fetch). Keep the classifier's
    // "do not refresh" verdict, but lead with the real body instead of
    // always claiming a login problem; /login kimi-coding is offered as a
    // fallback, not the diagnosis.
    throw new Error(
      `Kimi Code rejected the request (${response.status}${bodyText ? `: ${bodyText}` : ""}). ` +
        "If this is unexpected, sign in again with /login kimi-coding.",
    );
  }

  const refreshed = await deps.refreshAccessToken(accessToken);
  if (!refreshed || refreshed === accessToken) {
    throw new Error(KIMI_LOGIN_REQUIRED_MESSAGE);
  }
  return request(refreshed);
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
