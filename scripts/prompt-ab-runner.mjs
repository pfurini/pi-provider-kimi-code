#!/usr/bin/env node
/**
 * Thin CLI wrapper around the pure A/B harness in src/prompt-ab.ts (WS-L,
 * plan PR 6, R9). tsconfig.json excludes `scripts/` from typecheck, so this
 * file stays plain JS and delegates every typechecked/unit-tested rule to
 * src/prompt-ab.ts — this script itself is never imported by tests/*.test.ts.
 *
 * Usage:
 *   node scripts/prompt-ab-runner.mjs [--corpus <dir>] [--include-examples]
 *     [--transport native|kimi-override] [--addendum on|off]
 *
 * Requires KIMI_API_KEY in the environment to issue live requests (same
 * credential documented at the top of index.ts). Without it, prints an
 * actionable message and exits non-zero — it never fabricates a report.
 * This script never sets KIMI_LIVE (that variable gates the package's own
 * live-contract test suite, tests/live-contracts.test.ts, unrelated to this
 * runner) and is never invoked by the test suite.
 *
 * Caveat: requests here send only `authorization` + `content-type` (plus
 * `anthropic-version` for the native transport) — never
 * resolveKimiIdentityHeaders (src/device.ts). A live A/B run therefore
 * presents a different request identity than a real session's
 * before_provider_headers hook would. Since D9 gates default-enablement of
 * any addendum on this evidence, treat a run's numbers as directional until
 * the runner is updated to match a real session's identity headers.
 */
import { parseArgs } from "node:util";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { buildKimiPromptAddendum, KIMI_PROMPT_ADDENDA } from "../src/prompt-addenda.ts";
import { defaultPromptsConfig, DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { getBaseUrl } from "../src/constants.ts";
import { aggregateResults, expandRunMatrix, formatAbReport, loadCorpus } from "../src/prompt-ab.ts";

// getBaseUrl() (src/constants.ts, plan PR 7) always resolves the single
// override base (/coding/v1) this package's own request paths use. The
// native-transport cell here bypasses this package's registration entirely —
// it hits the native anthropic-messages base directly for A/B comparison —
// so it needs its own base, not getBaseUrl()'s override-only value. Mirrors
// the env override precedence getBaseUrl() itself used to apply per protocol.
const NATIVE_ANTHROPIC_BASE_URL =
  process.env.KIMI_CODE_BASE_URL || process.env.KIMI_BASE_URL || "https://api.kimi.com/coding";

const here = dirname(fileURLToPath(import.meta.url));
const defaultCorpusDir = join(here, "..", "corpus", "prompt-addenda");

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      corpus: { type: "string", default: defaultCorpusDir },
      "include-examples": { type: "boolean", default: false },
      transport: { type: "string" },
      addendum: { type: "string" },
    },
  });
  return values;
}

// Builds the config an on/off cell should see: every catalog entry off,
// except targetAddendum forced to this cell's arm. Mirrors
// buildKimiPromptAddendum's own config-driven gating so the runner exercises
// exactly the mechanism a real session would.
function configForCell(cell) {
  const prompts = defaultPromptsConfig();
  const targetId = cell.case.targetAddendum;
  if (targetId && Object.hasOwn(prompts, targetId)) {
    prompts[targetId] = { enabled: cell.addendum === "on" };
  }
  return { ...DEFAULT_KIMI_CODE_CONFIG, prompts };
}

function buildRequestBody(cell, systemPrompt) {
  const messages = cell.case.conversation.map((turn) => ({
    role: turn.role,
    content: turn.content,
  }));
  if (cell.api === "anthropic-messages") {
    return {
      model: cell.case.model,
      system: systemPrompt,
      messages: messages.filter((m) => m.role !== "system"),
      max_tokens: 1024,
    };
  }
  const withSystem = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;
  return { model: cell.case.model, messages: withSystem, max_tokens: 1024 };
}

async function runCellLive(cell, apiKey) {
  const config = configForCell(cell);
  const addendum = buildKimiPromptAddendum(config, { id: cell.case.model });
  const systemPrompt = addendum ?? "";
  const baseUrl = cell.api === "anthropic-messages" ? NATIVE_ANTHROPIC_BASE_URL : getBaseUrl();
  const path = cell.api === "anthropic-messages" ? "/v1/messages" : "/chat/completions";
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      ...(cell.api === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {}),
    },
    body: JSON.stringify(buildRequestBody(cell, systemPrompt)),
  });
  // Abort on any non-2xx response instead of aggregating its error body as a
  // zero-cost cell: a run with a bad credential or a server outage must fail
  // loudly, never print a plausible all-zero report ("never fabricate
  // results", README). Status only — never echo request headers.
  if (!response.ok) {
    throw new Error(
      `case "${cell.case.id}" (${cell.transport}, addendum ${cell.addendum}): ` +
        `HTTP ${response.status} ${response.statusText} from ${baseUrl}${path}`,
    );
  }
  return response.json();
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));

  const cases = loadCorpus(args.corpus, { includeExamples: args["include-examples"] });
  let matrix = expandRunMatrix(cases);
  if (args.transport) matrix = matrix.filter((cell) => cell.transport === args.transport);
  if (args.addendum) matrix = matrix.filter((cell) => cell.addendum === args.addendum);

  console.log(
    `[prompt-ab-runner] loaded ${cases.length} case(s) from ${args.corpus}, ` +
      `${KIMI_PROMPT_ADDENDA.length} catalog addendum(a), ${matrix.length} run cell(s).`,
  );

  const apiKey = process.env.KIMI_API_KEY;
  if (!apiKey) {
    console.error(
      "[prompt-ab-runner] KIMI_API_KEY is not set. The A/B runner only issues " +
        "live requests with real Kimi credentials and never fabricates a " +
        "report — set KIMI_API_KEY and re-run to get results.",
    );
    process.exitCode = 1;
    return;
  }

  // The sole impure branch: issues one live request per cell, applying the
  // addendum through buildKimiPromptAddendum exactly as registerKimiPromptAddenda
  // would, then aggregates and prints the on/off delta report.
  const completed = [];
  for (const cell of matrix) {
    const response = await runCellLive(cell, apiKey);
    completed.push({ ...cell, response });
  }
  console.log(formatAbReport(aggregateResults(completed)));
}

main().catch((error) => {
  console.error("[prompt-ab-runner] failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
