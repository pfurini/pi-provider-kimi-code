#!/usr/bin/env node
/**
 * Packed-install smoke (plan PR 10, slice B). Heavy leg: packs the package,
 * installs the tarball into a throwaway project OUTSIDE the repo, and asserts
 * the installed copy is exactly what shipped and still parses under Node's
 * type-strip loader with Pi's peerDependencies UNinstalled.
 *
 * NEVER run this against the repo's own node_modules — `--omit=peer` and the
 * throwaway install directory both exist specifically so this never touches
 * (or needs) the pinned Pi fork symlinks under node_modules/@earendil-works.
 *
 * Usage:
 *   node scripts/smoke-tarball.mjs                # installs to <os tmpdir>/pi-provider-kimi-code-smoke
 *   SMOKE_DIR=/tmp/foo node scripts/smoke-tarball.mjs   # CI: $RUNNER_TEMP/smoke
 *
 * Exits non-zero on any failure; prints a human summary on success.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import process from "node:process";

import { ALLOWED_TOP_LEVEL } from "./tarball-allowlist.ts";

const packageRoot = resolve(new URL("..", import.meta.url).pathname);

const defaultSmokeDir = join(tmpdir(), "pi-provider-kimi-code-smoke");
const smokeDir = resolve(process.env.SMOKE_DIR || defaultSmokeDir);

// Strip-safety exceptions still come from vendor/manifest.json below — both
// this script and tests/tarball-smoke.test.ts (R4) read that same manifest,
// so only the top-level allow-list needed sharing.

const failures = [];

function fail(message) {
  failures.push(message);
  console.error(`[smoke-tarball] FAIL: ${message}`);
}

function walk(dir, base = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, base, acc);
    } else {
      acc.push(relative(base, full));
    }
  }
  return acc;
}

mkdirSync(smokeDir, { recursive: true });

console.log(`[smoke-tarball] packing ${packageRoot}`);
const packOutput = execFileSync("npm", ["pack", "--json", "--pack-destination", smokeDir], {
  cwd: packageRoot,
  encoding: "utf8",
});
const [packResult] = JSON.parse(packOutput);
const tarballName = packResult.filename;
const tarballPath = join(smokeDir, tarballName);
console.log(`[smoke-tarball] tarball: ${tarballName} (${packResult.entryCount} entries)`);

const installDir = join(smokeDir, "install");
if (existsSync(installDir)) {
  rmSync(installDir, { recursive: true, force: true });
}
mkdirSync(installDir, { recursive: true });
writeFileSync(
  join(installDir, "package.json"),
  JSON.stringify({ name: "smoke", private: true }, null, 2),
);

console.log(`[smoke-tarball] installing ${tarballName} into ${installDir} (--omit=peer)`);
execFileSync("npm", ["install", tarballPath, "--omit=peer", "--no-audit", "--no-fund"], {
  cwd: installDir,
  stdio: "inherit",
});

const installedRoot = join(installDir, "node_modules", "pi-provider-kimi-code");
if (!existsSync(installedRoot)) {
  fail(`installed package not found at ${installedRoot}`);
} else {
  const installedFiles = walk(installedRoot);

  for (const relPath of installedFiles) {
    const segment = relPath.split("/")[0];
    if (!ALLOWED_TOP_LEVEL.has(segment)) {
      fail(`unexpected top-level entry in installed package: ${segment}`);
    }
    if (relPath.endsWith(".test.ts")) {
      fail(`installed package contains a test file: ${relPath}`);
    }
  }

  // Pi peerDependencies must be absent: this is the "published-Pi types
  // absent" condition the parse check below actually exercises.
  const peerDirs = ["@earendil-works"];
  for (const peer of peerDirs) {
    const peerPath = join(installDir, "node_modules", peer);
    if (existsSync(peerPath)) {
      fail(`Pi peerDependencies were installed despite --omit=peer: ${peerPath}`);
    }
  }

  let manifest;
  const manifestPath = join(installedRoot, "vendor", "manifest.json");
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } else {
    fail(`vendor/manifest.json missing from installed package`);
    manifest = { files: [] };
  }
  const notStripSafe = new Set(
    manifest.files.filter((f) => !f.stripSafe).map((f) => f.vendoredPath),
  );

  // `.d.ts` files are declaration-only — never loaded or type-stripped at
  // runtime — so the strip-parse invariant does not apply (a type-only
  // `declare const x: T;` has no initializer to survive stripping). This mirrors
  // the same exclusion in tests/tarball-smoke.test.ts.
  const tsFiles = installedFiles.filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"));
  let parsed = 0;
  for (const relPath of tsFiles) {
    if (notStripSafe.has(relPath)) continue;
    const source = readFileSync(join(installedRoot, relPath), "utf8");
    try {
      stripTypeScriptTypes(source, { mode: "strip" });
      parsed++;
    } catch (error) {
      fail(`installed ${relPath} failed to parse: ${error.message}`);
    }
  }
  console.log(`[smoke-tarball] entry parses: ok (${parsed}/${tsFiles.length} installed .ts files)`);
  console.log(
    `[smoke-tarball] installed package: ${installedFiles.length} files under ${installedRoot}`,
  );
}

if (failures.length > 0) {
  console.error(`[smoke-tarball] ${failures.length} failure(s)`);
  process.exit(1);
}

console.log(
  `[smoke-tarball] tarball ${tarballName}: ${packResult.entryCount} files, ${packResult.size} bytes`,
);
console.log("[smoke-tarball] OK — packed-install smoke passed");
