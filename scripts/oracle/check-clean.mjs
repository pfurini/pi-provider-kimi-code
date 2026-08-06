#!/usr/bin/env node
// Hermetic oracle — determinism gate (plan PR 5, WS-E I8).
//
// Regenerates the fixtures twice and asserts the second run is byte-identical
// to the first (fixtures AND metadata). A diff means generation is not
// deterministic (an unsorted key, a timestamp, a Set/Map iteration order) and
// the oracle cannot be trusted as a drift detector. CI runs this on every
// vendor-pin advance.
//
// Usage: node scripts/oracle/check-clean.mjs [<kimi-code-checkout-path>]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const FIXTURE_DIR = join(REPO, "tests", "fixtures", "oracle");
const GENERATE = join(HERE, "generate.mjs");
const checkoutArg = process.argv[2];

function snapshot() {
  const files = readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort();
  /** @type {Record<string, string>} */
  const out = {};
  for (const file of files) {
    out[file] = createHash("sha256")
      .update(readFileSync(join(FIXTURE_DIR, file)))
      .digest("hex");
  }
  return out;
}

function regenerate() {
  const args = [GENERATE];
  if (checkoutArg !== undefined) args.push(checkoutArg);
  execFileSync(process.execPath, args, { stdio: "inherit" });
}

regenerate();
const first = snapshot();
regenerate();
const second = snapshot();

const firstJson = JSON.stringify(first, null, 2);
const secondJson = JSON.stringify(second, null, 2);
if (firstJson !== secondJson) {
  process.stderr.write("oracle: double-regeneration is NOT byte-clean.\n");
  process.stderr.write(`first:\n${firstJson}\nsecond:\n${secondJson}\n`);
  process.exit(1);
}

process.stdout.write(
  `oracle: double-regeneration byte-clean (${Object.keys(second).length} files).\n`,
);
