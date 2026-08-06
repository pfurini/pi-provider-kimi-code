/**
 * I12 / WS-I / DoD: the README privacy table is generated from the D5
 * identity table (src/identity-modes.ts), not hand-maintained prose. This
 * test is the mechanical drift check — see R3 in the PR 9 sub-plan for why
 * the generator keys off the data module (the machine-readable D5 table in
 * code) rather than docs/identity-truth-table.md.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PROVIDER_VERSION, KIMI_UPSTREAM_VERSION } from "../src/constants.ts";
import { BEGIN_MARKER, END_MARKER, renderPrivacyTable } from "../scripts/generate-privacy-table.ts";

const readmePath = fileURLToPath(new URL("../README.md", import.meta.url));

describe("README privacy table generation (I12, WS-I, DoD)", () => {
  it("the committed README block is byte-identical to renderPrivacyTable()'s output", () => {
    const readme = readFileSync(readmePath, "utf8");
    const beginIndex = readme.indexOf(BEGIN_MARKER);
    const endIndex = readme.indexOf(END_MARKER);
    assert.notEqual(beginIndex, -1, "README.md is missing the BEGIN:privacy-table marker");
    assert.notEqual(endIndex, -1, "README.md is missing the END:privacy-table marker");
    const committed = readme.slice(beginIndex, endIndex + END_MARKER.length);
    assert.equal(
      committed,
      renderPrivacyTable(),
      "README's privacy table has drifted from src/identity-modes.ts; regenerate with " +
        "`node scripts/generate-privacy-table.ts --write`",
    );
  });

  it("never embeds a resolved PROVIDER_VERSION / KIMI_UPSTREAM_VERSION value (placeholders only, PR 10 safety)", () => {
    // A literal resolved version string here would make this test fail the
    // moment PR 10 bumps PROVIDER_VERSION without anyone touching README —
    // the table must derive from the constants without baking in their
    // current values (sub-plan §3 "never hardcode version strings").
    const table = renderPrivacyTable();
    assert.ok(
      !table.includes(PROVIDER_VERSION),
      "table must not embed the resolved PROVIDER_VERSION",
    );
    assert.ok(
      !table.includes(KIMI_UPSTREAM_VERSION),
      "table must not embed the resolved KIMI_UPSTREAM_VERSION",
    );
    assert.ok(table.includes("<P>"), "expected the <P> placeholder token");
    assert.ok(table.includes("<V>"), "expected the <V> placeholder token");
  });

  it("emits one row per identity mode, un-padded pipes, no column alignment", () => {
    const table = renderPrivacyTable();
    for (const mode of ["native", "minimal", "kimi-code-compatible"]) {
      assert.ok(table.includes(`\`${mode}\``), `expected a row for mode "${mode}"`);
    }
    // "Un-padded" (deterministic regardless of version-string length changes):
    // no run of two or more spaces around a pipe cell separator.
    assert.ok(!/\|  +\S/.test(table) && !/\S  +\|/.test(table), "expected un-padded pipe cells");
  });
});
