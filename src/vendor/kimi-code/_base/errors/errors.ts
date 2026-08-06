/**
 * Local shim (OUR code, not vendored upstream) providing the minimal
 * `Error2` / `BugIndicatingError` surface the vendored kimi-code modules
 * import via `#/_base/errors/errors`. Kept structurally faithful to upstream
 * so the vendored files stay byte-verbatim; excluded from the vendor manifest
 * (which lists only the 6 upstream files).
 */

export class Error2 extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "Error2";
    this.code = code;
  }
}

export class BugIndicatingError extends Error {
  constructor(message?: string) {
    super(message ?? "An unexpected bug occurred.");
    this.name = "BugIndicatingError";
  }
}
