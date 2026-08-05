// WS-Q capability probe (D1 fork-only activation gate). The package is
// semver-indistinguishable from published Pi (the fork self-reports the
// merged upstream version), so fork-only guarantees must be detected
// structurally via the exported `piForkCapabilities` marker set instead of a
// version check. `piForkCapabilities` is `undefined` on published Pi builds.

const REQUIRED_CAPABILITY = "composed-default-stream-fn";

/**
 * Throws an actionable error unless `caps` carries the composed-default-
 * stream-fn marker (WS-P/WS-Q). Called at the top of the KimiCode() factory,
 * before any provider registration: without it, bare-Agent / background-agent
 * traffic bypasses every package middleware layer (auth, headers, payload
 * normalization) with no warning at all, so activation must fail loudly
 * instead of degrading silently.
 */
export function assertKimiForkCapabilities(caps: ReadonlySet<string> | undefined): void {
  if (caps?.has(REQUIRED_CAPABILITY)) return;
  throw new Error(
    `pi-provider-kimi-code requires the Pi fork carrying WS-P/WS-Q (${REQUIRED_CAPABILITY}). ` +
      `This Pi build does not expose piForkCapabilities["${REQUIRED_CAPABILITY}"]; see README fork requirement.`,
  );
}
