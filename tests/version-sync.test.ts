/**
 * Version-consistency guard (plan PR 10, slice A). package.json's version and
 * src/constants.ts's PROVIDER_VERSION must move in lockstep — the release
 * workflow (release-command.yml) bumps both in the same commit, so this test
 * never hardcodes a version number: it asserts the two sources agree with each
 * other, and separately asserts the Pi peerDependencies range (plan D1, line
 * 370): fork-only support, `>=0.83.0 <0.84.0` is a semver formality — the real
 * gate is the WS-Q capability probe at activation.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { PROVIDER_VERSION } from "../src/constants.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8"));
}

const PEER_RANGE = ">=0.83.0 <0.84.0";
const PEER_NAMES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
] as const;

describe("version sync (package.json <-> PROVIDER_VERSION)", () => {
  it("package.json version matches PROVIDER_VERSION", () => {
    const pkg = readJson(join(repoRoot, "package.json"));
    assert.equal(pkg.version, PROVIDER_VERSION);
  });

  it("package-lock.json root version matches package.json version (no lockfile drift)", () => {
    const pkg = readJson(join(repoRoot, "package.json"));
    const lock = readJson(join(repoRoot, "package-lock.json"));
    assert.equal(lock.version, pkg.version, "package-lock.json root version");
    const rootEntry = (lock.packages as Record<string, { version?: string }>)?.[""];
    assert.equal(rootEntry?.version, pkg.version, 'package-lock.json packages[""].version');
  });

  it("pins all three Pi peerDependencies to the fork-only range (D1, line 370)", () => {
    const pkg = readJson(join(repoRoot, "package.json"));
    const peers = pkg.peerDependencies as Record<string, string> | undefined;
    assert.ok(peers, "package.json declares peerDependencies");
    for (const name of PEER_NAMES) {
      assert.equal(peers?.[name], PEER_RANGE, `peerDependencies["${name}"]`);
    }
  });
});
