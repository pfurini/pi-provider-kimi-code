/**
 * Offline tarball-manifest + parse test (plan PR 10, slice B). Runs `npm pack
 * --dry-run` (no install, no network, fast — belongs in the gate) and asserts:
 *
 * 1. the packed file set stays within the allowed top-level segments (R4: a
 *    stable formulation over top-level path segments, never a frozen path
 *    list, so a new src/ file cannot break this test);
 * 2. none of the excluded dev-only trees/files leak into the tarball
 *    (negatives — the real guard, since the positive set alone would still
 *    admit e.g. a stray tests/ file placed at the top level);
 * 3. index.ts and every packed *.ts file parses under Node's built-in
 *    stripTypeScriptTypes (R5) — "Pi types absent" is irrelevant here because
 *    stripTypeScriptTypes only erases type syntax, it never resolves imports.
 *
 * One vendored file (reasoning-key.ts) is a known, already-documented
 * exception: it uses a TypeScript parameter-property constructor, which
 * Node's strip-only loader rejects (see vendor/manifest.json's `stripSafe`
 * flag and docs/upstream-interfaces.md, and the existing patch-and-load
 * contract test in tests/vendor-drift.test.ts). This test reads that same
 * flag instead of re-deriving the exception, so the two tests cannot drift
 * apart on which files are expected to fail.
 *
 * The installed-copy counterpart (does the same parse against what actually
 * lands in node_modules after a real `npm install <tarball>`, with Pi peers
 * omitted) is scripts/smoke-tarball.mjs — deliberately NOT run here since it
 * installs into a throwaway directory outside the repo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { ALLOWED_TOP_LEVEL } from "../scripts/tarball-allowlist.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

// Verified against the actual current pack (44 files): LICENSE is npm's own
// forced inclusion (not in package.json's `files` array).

const EXCLUDED_TOP_LEVEL_PREFIXES = [
  "tests/",
  "docs/",
  "scripts/",
  ".github/",
  "corpus/",
  ".pi/",
  ".pi-fork/",
];
const EXCLUDED_EXACT_PATHS = [
  "tsconfig.json",
  "tsconfig.vendor.json",
  "pi-fork.json",
  "release-naming.env",
];

interface PackedFile {
  path: string;
}
interface PackResult {
  files: PackedFile[];
}

interface ManifestEntry {
  vendoredPath: string;
  stripSafe: boolean;
}
interface Manifest {
  files: ManifestEntry[];
}

function runPack(): PackResult {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const [pkg] = JSON.parse(out) as PackResult[];
  return pkg;
}

describe("tarball manifest (npm pack --dry-run, offline)", () => {
  const pkg = runPack();
  const paths = pkg.files.map((f) => f.path);

  it("packs at least one file (sanity: npm pack actually ran)", () => {
    assert.ok(paths.length > 0);
  });

  it("packs only the allowed top-level segments", () => {
    const topLevel = new Set(paths.map((p) => p.split("/")[0]));
    for (const segment of topLevel) {
      assert.ok(
        ALLOWED_TOP_LEVEL.has(segment),
        `unexpected top-level segment in packed tarball: ${segment}`,
      );
    }
  });

  it("excludes dev-only directories", () => {
    for (const prefix of EXCLUDED_TOP_LEVEL_PREFIXES) {
      const offender = paths.find((p) => p.startsWith(prefix));
      assert.equal(offender, undefined, `packed path starts with excluded prefix ${prefix}`);
    }
  });

  it("excludes dev-only top-level config files", () => {
    for (const exact of EXCLUDED_EXACT_PATHS) {
      assert.ok(!paths.includes(exact), `packed path must not include ${exact}`);
    }
  });

  it("excludes every *.test.ts file", () => {
    const offender = paths.find((p) => p.endsWith(".test.ts"));
    assert.equal(offender, undefined, `packed path must not be a test file: ${offender}`);
  });

  it("index.ts and every packed *.ts file parses under Node's stripTypeScriptTypes", () => {
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, "vendor", "manifest.json"), "utf8"),
    ) as Manifest;
    const notStripSafe = new Set(
      manifest.files.filter((f) => !f.stripSafe).map((f) => f.vendoredPath),
    );
    // Pins the exception set itself (tests/vendor-drift.test.ts only pins
    // file count + SHA-256, not the stripSafe flag values): a second file
    // flipping to stripSafe: false must not silently drop out of this
    // parse check without anyone noticing.
    assert.equal(
      notStripSafe.size,
      1,
      `expected exactly one stripSafe:false vendor file (reasoning-key.ts), found: ${[...notStripSafe].join(", ")}`,
    );

    // `.d.ts` files are declaration-only — never loaded or type-stripped at
    // runtime — so the strip-parse invariant does not apply (a type-only
    // `export const x: string;` has no initializer to survive stripping).
    const tsPaths = paths.filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"));
    assert.ok(tsPaths.includes("index.ts"), "index.ts is packed");
    assert.ok(tsPaths.length > 1, "at least one src/vendor .ts file is packed");

    const failures: string[] = [];
    for (const relativePath of tsPaths) {
      if (notStripSafe.has(relativePath)) {
        // Known, manifest-documented exception (parameter-property ctor);
        // see docs/upstream-interfaces.md and tests/vendor-drift.test.ts.
        continue;
      }
      const source = readFileSync(join(repoRoot, relativePath), "utf8");
      try {
        stripTypeScriptTypes(source, { mode: "strip" });
      } catch (error) {
        failures.push(`${relativePath}: ${(error as Error).message}`);
      }
    }
    assert.deepEqual(failures, [], `files that failed to parse:\n${failures.join("\n")}`);
  });
});
