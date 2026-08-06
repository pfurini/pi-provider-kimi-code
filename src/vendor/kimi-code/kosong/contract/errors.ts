/**
 * Local shim (OUR code) for the `#/kosong/contract/errors` surface the vendored
 * `kimi-errors.ts` imports: `APIProviderQuotaExhaustedError`, `parseRetryAfterMs`,
 * `parseTraceId`.
 *
 * `classifyKimiQuotaError` constructs `new APIProviderQuotaExhaustedError(message,
 * requestId, retryAfterMs, traceId)` (4 args). Upstream's class extends
 * `APIStatusError → ChatProviderError → Error2`; the shim is a standalone
 * `Error` subclass carrying the same 4-arg shape and the status/code/fields
 * bridges read structurally. Nothing in our wiring does `instanceof
 * APIStatusError`, so the flattened hierarchy is safe (see sub-plan C1.3).
 *
 * `parseRetryAfterMs` / `parseTraceId` are copied verbatim from upstream
 * `kosong/contract/errors.ts` at the manifest pin so `classifyKimiQuotaError`
 * behaves faithfully. `code` carries upstream's `PROVIDER_API_ERROR_CODE`
 * value, which is what upstream's class passes to `super`.
 */

export class APIProviderQuotaExhaustedError extends Error {
  readonly status = 429;
  readonly code = "provider.api_error";
  readonly requestId: string | null;
  readonly retryAfterMs: number | null;
  readonly traceId: string | null;

  constructor(
    message: string,
    requestId?: string | null,
    retryAfterMs?: number | null,
    traceId?: string | null,
  ) {
    super(message);
    this.name = "APIProviderQuotaExhaustedError";
    this.requestId = requestId ?? null;
    this.retryAfterMs = retryAfterMs ?? null;
    this.traceId = traceId ?? null;
  }
}

export function parseRetryAfterMs(headers: unknown): number | null {
  const raw =
    headers !== null &&
    typeof headers === "object" &&
    typeof (headers as { get?: unknown }).get === "function"
      ? (headers as { get(name: string): string | null }).get("retry-after")
      : null;
  if (raw === null || raw === undefined) return null;
  const seconds = Number.parseInt(raw, 10);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds * 1000;
}

export function parseTraceId(headers: unknown): string | null {
  const raw =
    headers !== null &&
    typeof headers === "object" &&
    typeof (headers as { get?: unknown }).get === "function"
      ? (headers as { get(name: string): string | null }).get("x-trace-id")
      : null;
  if (raw === null || raw === undefined || raw.length === 0) return null;
  return raw;
}
