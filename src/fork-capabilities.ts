// WS-Q capability probe (D1 fork-only activation gate). The package is
// semver-indistinguishable from published Pi (the fork self-reports the
// merged upstream version), so fork-only guarantees must be detected
// structurally via the exported `piForkCapabilities` marker set instead of a
// version check. `piForkCapabilities` is `undefined` on published Pi builds.

// Every marker this package's code actually depends on, not just a proxy for
// the fork's identity. Probing one and inheriting the rest works only because
// the pinned fork ships them together; on a build carrying a subset, the
// missing guarantees degrade silently instead of failing activation:
const REQUIRED_CAPABILITIES = [
  // Bare-Agent / background-agent traffic reaches the composed pipeline. Without
  // it that traffic bypasses every middleware layer (auth, headers, payload
  // normalization) with no warning at all.
  "composed-default-stream-fn",
  // Provider hooks scope on the request's model (src/companion.ts). Without it
  // they key off the session's selected model and mis-scope cross-provider.
  "provider-event-model",
  // getProviderAuth accepts {forceOAuthRefresh, rejectedAccessToken} (src/auth.ts).
  // Without it the options are ignored, 401 recovery never rotates the token,
  // and every stale-token request surfaces as login-required.
  "force-oauth-refresh",
  // Kimi OAuth errors never echo response bodies or error_description text.
  // src/auth.ts logs caught refresh errors on that guarantee.
  "kimi-oauth-error-hardening",
  // Ambiguous bare-Agent dispatch fails loudly instead of silently routing
  // through whichever session happens to be newest.
  "unscoped-bare-agent-ambiguity",
] as const;

/**
 * Throws an actionable error unless `caps` carries every WS-P/WS-Q marker this
 * package depends on. Called at the top of the KimiCode() and KimiTools()
 * factories, before any registration: the degradations above are all silent, so
 * activation must fail loudly rather than half-work.
 */
export function assertKimiForkCapabilities(caps: ReadonlySet<string> | undefined): void {
  const missing = REQUIRED_CAPABILITIES.filter((capability) => !caps?.has(capability));
  if (missing.length === 0) return;
  throw new Error(
    `pi-provider-kimi-code requires the Pi fork carrying WS-P/WS-Q. This Pi build ` +
      `is missing piForkCapabilities: ${missing.join(", ")}. See README fork requirement.`,
  );
}
