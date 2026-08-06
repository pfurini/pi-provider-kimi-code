/**
 * WS-L A/B runner harness (Slice D, plan PR 6, R3). All offline: imports only
 * the pure `src/prompt-ab.ts` logic, never `scripts/prompt-ab-runner.mjs` (the
 * CLI's live-execution branch is impure and stays unreachable here — never set
 * KIMI_LIVE).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  aggregateResults,
  expandRunMatrix,
  formatAbReport,
  loadCorpus,
  perTurnTokenCost,
  type CompletedCell,
  type CorpusCase,
} from "../src/prompt-ab.ts";

const CORPUS_DIR = join(import.meta.dirname, "..", "corpus", "prompt-addenda");

function makeCase(overrides: Partial<CorpusCase> = {}): CorpusCase {
  return {
    id: "k3-fixture-case",
    description: "fixture case",
    model: "k3",
    targetAddendum: "k3-tool-grounding",
    conversation: [{ role: "user", content: "hi" }],
    failureSignature: { kind: "regex", pattern: "fail" },
    createdAt: "2026-08-06",
    source: "manual",
    ...overrides,
  };
}

describe("loadCorpus", () => {
  it("excludes example cases by default", () => {
    const cases = loadCorpus(CORPUS_DIR);
    assert.equal(
      cases.some((c) => c.id === "k3-phantom-edit"),
      false,
    );
  });

  it("includes the committed example case when includeExamples is true, shape-validated", () => {
    const cases = loadCorpus(CORPUS_DIR, { includeExamples: true });
    const example = cases.find((c) => c.id === "k3-phantom-edit");
    assert.ok(example, "expected the committed example-k3-repro.json to load");
    assert.equal(example?.model, "k3");
    assert.equal(example?.targetAddendum, "k3-tool-grounding");
    assert.equal(example?.example, true);
    assert.ok(Array.isArray(example?.conversation) && example.conversation.length > 0);
    assert.equal(example?.failureSignature.kind, "regex");
    // Pin that the committed corpus stays evaluatable in JS: the signature
    // must compile as `new RegExp(pattern, flags)` (loadCorpus enforces this
    // for every case; this assertion documents it against the shipped file).
    assert.doesNotThrow(
      () => new RegExp(example.failureSignature.pattern, example.failureSignature.flags),
    );
  });

  it("rejects a case whose failureSignature is not a valid JavaScript regex", () => {
    const dir = mkdtempSync(join(tmpdir(), "kimi-corpus-"));
    // PCRE-style inline flag: valid in PCRE, a SyntaxError in JS RegExp.
    writeFileSync(
      join(dir, "k3-bad-regex.json"),
      JSON.stringify({
        ...makeCase({ id: "k3-bad-regex" }),
        failureSignature: { kind: "regex", pattern: "(?i)\\bdone\\b" },
      }),
      "utf8",
    );

    assert.throws(
      () => loadCorpus(dir),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "CorpusCaseError" &&
        error.message.includes("failureSignature"),
    );
  });

  it("round-trips optional failureSignature.flags and rejects invalid flags", () => {
    const dir = mkdtempSync(join(tmpdir(), "kimi-corpus-"));
    writeFileSync(
      join(dir, "k3-flagged.json"),
      JSON.stringify({
        ...makeCase({ id: "k3-flagged" }),
        failureSignature: { kind: "regex", pattern: "\\bdone\\b", flags: "i" },
      }),
      "utf8",
    );

    const [loaded] = loadCorpus(dir);
    assert.deepEqual(loaded?.failureSignature, {
      kind: "regex",
      pattern: "\\bdone\\b",
      flags: "i",
    });

    writeFileSync(
      join(dir, "k3-bad-flags.json"),
      JSON.stringify({
        ...makeCase({ id: "k3-bad-flags" }),
        failureSignature: { kind: "regex", pattern: "\\bdone\\b", flags: "Z" },
      }),
      "utf8",
    );
    assert.throws(
      () => loadCorpus(dir),
      (error: unknown) => error instanceof Error && error.name === "CorpusCaseError",
    );
  });
});

describe("expandRunMatrix", () => {
  it("produces N x 2 x 2 cells with correct addendum/transport/api fields", () => {
    const cases = [makeCase({ id: "case-a" }), makeCase({ id: "case-b" })];
    const matrix = expandRunMatrix(cases);

    assert.equal(matrix.length, cases.length * 2 * 2);

    const addendumArms = new Set(matrix.map((cell) => cell.addendum));
    assert.deepEqual([...addendumArms].sort(), ["off", "on"]);

    const transportArms = new Set(matrix.map((cell) => cell.transport));
    assert.deepEqual([...transportArms].sort(), ["kimi-override", "native"]);

    for (const cell of matrix) {
      if (cell.transport === "native") assert.equal(cell.api, "anthropic-messages");
      else assert.equal(cell.api, "openai-completions");
    }

    // Every case appears exactly 4 times (2 addendum arms x 2 transports).
    for (const c of cases) {
      assert.equal(matrix.filter((cell) => cell.case.id === c.id).length, 4);
    }
  });

  it("returns an empty matrix for an empty case list", () => {
    assert.deepEqual(expandRunMatrix([]), []);
  });
});

describe("perTurnTokenCost", () => {
  it("reads the openai/kimi choices[0].usage shape", () => {
    const response = {
      choices: [{ usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }],
    };
    assert.equal(perTurnTokenCost(response), 150);
  });

  it("reads the Anthropic top-level usage shape (input_tokens/output_tokens)", () => {
    const response = { usage: { input_tokens: 80, output_tokens: 20 } };
    assert.equal(perTurnTokenCost(response), 100);
  });

  it("prefers an explicit total_tokens when present alongside input/output", () => {
    const response = { usage: { input_tokens: 80, output_tokens: 20, total_tokens: 999 } };
    assert.equal(perTurnTokenCost(response), 999);
  });

  it("returns 0, not NaN, when usage is missing entirely", () => {
    assert.equal(perTurnTokenCost({}), 0);
    assert.equal(perTurnTokenCost({ choices: [{}] }), 0);
    assert.equal(perTurnTokenCost(null), 0);
    assert.equal(perTurnTokenCost(undefined), 0);
  });

  it("falls back to choices[0].usage when the top-level usage is present but empty (R6)", () => {
    // A response can carry an empty top-level `usage: {}` alongside a
    // populated nested shape; the empty top-level record must not mask it.
    const response = {
      usage: {},
      choices: [{ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }],
    };
    assert.equal(perTurnTokenCost(response), 15);
  });
});

describe("aggregateResults / formatAbReport", () => {
  it("computes an on/off per-turn cost delta per case+transport from synthetic cells", () => {
    const caseA = makeCase({ id: "k3-case-a" });
    const cells: CompletedCell[] = [
      {
        case: caseA,
        addendum: "off",
        transport: "native",
        api: "anthropic-messages",
        response: { usage: { input_tokens: 100, output_tokens: 50 } },
      },
      {
        case: caseA,
        addendum: "on",
        transport: "native",
        api: "anthropic-messages",
        response: { usage: { input_tokens: 100, output_tokens: 70 } },
      },
    ];

    const report = aggregateResults(cells);
    assert.equal(report.rows.length, 1);
    const [row] = report.rows;
    assert.equal(row?.caseId, "k3-case-a");
    assert.equal(row?.transport, "native");
    assert.equal(row?.offCost, 150);
    assert.equal(row?.onCost, 170);
    assert.equal(row?.delta, 20);
  });

  it("produces deterministic formatted output, sorted by case then transport", () => {
    const cells: CompletedCell[] = [
      {
        case: makeCase({ id: "k3-b" }),
        addendum: "off",
        transport: "kimi-override",
        api: "openai-completions",
        response: { choices: [{ usage: { total_tokens: 40 } }] },
      },
      {
        case: makeCase({ id: "k3-a" }),
        addendum: "off",
        transport: "native",
        api: "anthropic-messages",
        response: { usage: { input_tokens: 10, output_tokens: 10 } },
      },
    ];

    const first = formatAbReport(aggregateResults(cells));
    const second = formatAbReport(aggregateResults(cells.slice().reverse()));
    assert.equal(first, second);
    assert.ok(first.split("\n")[1]?.includes("k3-a"));
    assert.ok(first.split("\n")[2]?.includes("k3-b"));
  });

  it("renders '-' for a missing arm rather than crashing", () => {
    const cells: CompletedCell[] = [
      {
        case: makeCase({ id: "k3-only-off" }),
        addendum: "off",
        transport: "native",
        api: "anthropic-messages",
        response: { usage: { input_tokens: 5, output_tokens: 5 } },
      },
    ];
    const formatted = formatAbReport(aggregateResults(cells));
    assert.ok(formatted.includes("k3-only-off"));
    assert.ok(formatted.includes("-"));
  });
});
