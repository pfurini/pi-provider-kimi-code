/**
 * The only top-level segments a packed tarball may contain (R4: a stable
 * formulation over top-level path segments, never a frozen path list, so a
 * new src/ file cannot break the check). Shared by scripts/smoke-tarball.mjs
 * (packed-install smoke, outside the repo) and tests/tarball-smoke.test.ts
 * (offline `npm pack --dry-run` check) so the two allow-lists cannot drift
 * apart.
 */
export const ALLOWED_TOP_LEVEL: ReadonlySet<string> = new Set([
  "LICENSE",
  "README.md",
  "THIRD_PARTY_NOTICES.md",
  "index.ts",
  "package.json",
  "src",
  "vendor",
]);
