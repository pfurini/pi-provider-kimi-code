#!/usr/bin/env node
// Generates the README "Privacy / identity headers" table from the D5
// identity truth table (src/identity-modes.ts) — the single source of truth
// for the identity middleware (plan PR 9 / I12 / DoD "README privacy table
// is generated from it"). Reads IDENTITY_TABLE via identityDescriptorFor();
// never extends src/identity-modes.ts itself (that module belongs to PR 4 —
// this script is its consumer, not a second source of truth).
//
// Table cells show the `<P>` / `<V>` placeholder tokens, never a resolved
// PROVIDER_VERSION / KIMI_UPSTREAM_VERSION value — the same convention
// docs/identity-truth-table.md already uses. That keeps the committed table
// byte-stable across a version bump (PR 10 bumps PROVIDER_VERSION); the
// legend line still names the real constants so the mapping is traceable.
//
// Usage:
//   node scripts/generate-privacy-table.ts            print the block, exit
//                                                      nonzero if README.md
//                                                      has drifted (--check)
//   node scripts/generate-privacy-table.ts --write     rewrite README.md's
//                                                      marker block in place

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { KIMI_UPSTREAM_VERSION, PROVIDER_VERSION } from "../src/constants.ts";
import { IDENTITY_MODES, identityDescriptorFor } from "../src/identity-modes.ts";

export const BEGIN_MARKER = "<!-- BEGIN:privacy-table -->";
export const END_MARKER = "<!-- END:privacy-table -->";

function placeholderUserAgent(userAgent: string | null): string {
  if (userAgent === null) return "none (defer to model/provider)";
  return userAgent.replace(PROVIDER_VERSION, "<P>").replace(KIMI_UPSTREAM_VERSION, "<V>");
}

export function renderPrivacyTable(): string {
  const header =
    "| mode | User-Agent (chat) | X-Msh-* identity set sent? | device_id file touched? | custom-header precedence |";
  const separator = "| --- | --- | --- | --- | --- |";
  const rows = IDENTITY_MODES.map((mode) => {
    const descriptor = identityDescriptorFor(mode, "chat");
    const userAgent = placeholderUserAgent(descriptor.userAgent);
    // Both columns track the same flag: device.ts's getStableDeviceId (the
    // only device_id file read/write site) is reached exclusively through
    // getKimiProviderHeaders, which resolveKimiIdentityHeaders calls only
    // when descriptor.mshIdentity is true.
    const identitySet = descriptor.mshIdentity ? "yes" : "no";
    const deviceTouched = descriptor.mshIdentity ? "yes" : "no";
    return `| \`${mode}\` | ${userAgent} | ${identitySet} | ${deviceTouched} | lowest, reserved-filtered |`;
  });
  const legend =
    "`<P>` = `PROVIDER_VERSION`, `<V>` = `KIMI_UPSTREAM_VERSION` (`src/constants.ts`). " +
    "This table covers the `chat` request class only — the five non-chat classes " +
    "(catalog/uploads/usage/search/fetch) and the per-header breakdown live in " +
    "[docs/identity-truth-table.md](docs/identity-truth-table.md).";
  const probeStatus =
    "**Live-verified (2026-08-06):** all three modes were accepted by the live Kimi server " +
    "(`/coding/v1` chat, catalog, usage, and search all returned 200), including an unknown " +
    "User-Agent product and an unknown `X-Msh-Platform` token — the server gates on the bearer, " +
    'not on client identity. See docs/identity-truth-table.md "Live-probe status".';
  return [BEGIN_MARKER, header, separator, ...rows, "", legend, "", probeStatus, END_MARKER].join(
    "\n",
  );
}

function main(): void {
  const write = process.argv.includes("--write");
  const readmePath = fileURLToPath(new URL("../README.md", import.meta.url));
  const readme = readFileSync(readmePath, "utf8");
  const block = renderPrivacyTable();
  const beginIndex = readme.indexOf(BEGIN_MARKER);
  const endIndex = readme.indexOf(END_MARKER);
  if (beginIndex === -1 || endIndex === -1) {
    console.error(
      `README.md is missing the ${BEGIN_MARKER} / ${END_MARKER} markers; add them once, then rerun --write.`,
    );
    process.exitCode = 1;
    return;
  }
  const next = readme.slice(0, beginIndex) + block + readme.slice(endIndex + END_MARKER.length);
  if (write) {
    writeFileSync(readmePath, next, "utf8");
    console.log("README.md privacy table regenerated.");
    return;
  }
  if (next !== readme) {
    console.error(
      "README.md privacy table is out of date. Run `node scripts/generate-privacy-table.ts --write` to regenerate.",
    );
    process.exitCode = 1;
    return;
  }
  console.log(block);
}

// Only run the CLI when this module is the entry point — a test import must
// never touch the filesystem or call process.exit.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
