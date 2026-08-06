#!/usr/bin/env node
// Hermetic oracle — fixture generator (plan PR 5, WS-E I8, reconciliation R7).
//
// Regenerates the committed override-mode reference fixtures under
// tests/fixtures/oracle/ from the REAL pinned kimi-code v2 provider. The
// provider is consumed through a pre-built esbuild bundle (see README) because
// the kimi-code checkout is an uninstalled pnpm workspace with no node_modules
// and no dist — R7's "openai/zod resolve from the checkout's node_modules"
// premise does NOT hold; `openai` is bundled in from THIS package's node_modules
// at bundle time via NODE_PATH, never added as our dependency.
//
// Usage:
//   node scripts/oracle/generate.mjs [<kimi-code-checkout-path>]
//
// Prerequisite (documented in scripts/oracle/README.md): build the bundle with
// esbuild first. This script fails with instructions if the bundle is absent.
// Output is deterministic (no timestamps, sorted keys) so check-clean.mjs can
// require a byte-identical second regeneration.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { canonicalizeBody } from "./canonicalize.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const BUNDLE = join(HERE, ".build", "upstream.bundle.mjs");
const FIXTURE_DIR = join(REPO, "tests", "fixtures", "oracle");
const MANIFEST = join(REPO, "vendor", "manifest.json");
const CONVERSATIONS_SRC = join(HERE, "conversations.mjs");

const CONFIG = {
  transport: "openai-completions",
  wireModelId: "kimi-for-coding",
  baseUrl: "https://api.kimi.com/coding/v1",
};

function fail(message) {
  process.stderr.write(`oracle: ${message}\n`);
  process.exit(1);
}

if (!existsSync(BUNDLE)) {
  fail(
    "upstream bundle missing at scripts/oracle/.build/upstream.bundle.mjs.\n" +
      "Build it first (see scripts/oracle/README.md):\n" +
      "  SRC=<kimi-code>/packages/agent-core-v2/src\n" +
      "  NODE_PATH=$(pwd)/node_modules npx --yes esbuild@0.24.0 scripts/oracle/upstream-entry.mjs \\\n" +
      "    --bundle --platform=node --format=esm \\\n" +
      '    --alias:#kimi="$SRC" --alias:#="$SRC" --external:node:* \\\n' +
      "    --outfile=scripts/oracle/.build/upstream.bundle.mjs",
  );
}

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
const sourceSHA = manifest.pin;
if (typeof sourceSHA !== "string" || sourceSHA.length === 0) {
  fail("vendor/manifest.json is missing a string `pin`");
}

// Optional checkout-path arg: sanity-check that the pin the fixtures claim is
// actually reachable in the checkout the bundle was built from. No recorded
// output (keeps metadata portable + deterministic).
const checkoutPath = process.argv[2];
if (checkoutPath !== undefined) {
  if (!existsSync(checkoutPath)) fail(`checkout path does not exist: ${checkoutPath}`);
  try {
    execFileSync("git", ["-C", checkoutPath, "cat-file", "-e", `${sourceSHA}^{commit}`], {
      stdio: "ignore",
    });
  } catch {
    fail(`manifest pin ${sourceSHA} is not reachable in checkout ${checkoutPath}`);
  }
}

const { buildUpstreamBodies } = await import(pathToFileURL(BUNDLE).href);
const bodies = await buildUpstreamBodies();

const corpusHash = createHash("sha256").update(readFileSync(CONVERSATIONS_SRC)).digest("hex");

// Clean the fixture dir of stale *.json so a removed conversation cannot leave
// an orphan fixture behind (byte-clean regeneration).
mkdirSync(FIXTURE_DIR, { recursive: true });
for (const entry of readdirSync(FIXTURE_DIR)) {
  if (entry.endsWith(".json")) rmSync(join(FIXTURE_DIR, entry));
}

const names = [];
for (const { name, body } of bodies) {
  names.push(name);
  const canonical = canonicalizeBody(body);
  writeFileSync(join(FIXTURE_DIR, `${name}.json`), JSON.stringify(canonical, null, 2) + "\n");
}
names.sort();

const metadata = {
  canonicalizationRules: "scripts/oracle/README.md",
  config: CONFIG,
  conversations: names,
  corpusHash,
  nodeVersion: process.version,
  scope: "override-mode (openai-completions / kimi transport) only",
  sourceSHA,
};
writeFileSync(join(FIXTURE_DIR, "metadata.json"), JSON.stringify(metadata, null, 2) + "\n");

process.stdout.write(
  `oracle: wrote ${names.length} fixtures + metadata to tests/fixtures/oracle/\n`,
);
