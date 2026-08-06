/**
 * Workflow-structure assertions (plan PR 10, slices C + D; R9). No YAML parser
 * is in devDependencies, so these are zero-dependency text assertions over
 * the raw workflow files — adequate for the properties that matter here
 * (which triggers exist, which jobs gate which, `continue-on-error`
 * placement) without forcing a new dependency through the fork-symlink dance.
 *
 * `sliceJob` extracts a single top-level job's block (its `<name>:` line
 * through the line before the next same-indent job key, or EOF) so
 * assertions can be scoped to "inside job X", not "anywhere in the file" —
 * load-bearing for slice D's central claim (a raw tag push cannot reach
 * `npm publish` without the gating job's `needs:`/`environment:`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const workflowsDir = join(repoRoot, ".github", "workflows");

function readWorkflow(name: string): string {
  return readFileSync(join(workflowsDir, name), "utf8");
}

/**
 * Extracts the text of a single job block: from `^  <jobName>:$` through the
 * line before the next `^  [A-Za-z0-9_-]+:$` at the same 2-space indent (a
 * new top-level job key), or EOF. Returns "" if the job key is not found.
 */
function sliceJob(text: string, jobName: string): string {
  const lines = text.split("\n");
  const startPattern = new RegExp(`^  ${jobName}:\\s*$`);
  const jobKeyPattern = /^  [A-Za-z0-9_-]+:\s*$/;
  const startIndex = lines.findIndex((line) => startPattern.test(line));
  if (startIndex === -1) return "";
  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i++) {
    if (jobKeyPattern.test(lines[i]!)) {
      endIndex = i;
      break;
    }
  }
  return lines.slice(startIndex, endIndex).join("\n");
}

/**
 * Whether a job block declares job-level `continue-on-error: true` — at
 * 4-space indent, directly under the job key (same level as `runs-on:`).
 * Per-step `continue-on-error:` (8-space indent, under a `steps:` list item)
 * does NOT count: several jobs use it to collect a step's pass/fail without
 * aborting the job early, then fail the job later from a summary step.
 */
function hasJobLevelContinueOnError(jobBlock: string): boolean {
  return /^ {4}continue-on-error:\s*true\s*$/m.test(jobBlock);
}

/** The `on:` trigger block: from `^on:$` through the line before `^\S`. */
function sliceOnBlock(text: string): string {
  const lines = text.split("\n");
  const startIndex = lines.findIndex((line) => /^on:\s*$/.test(line));
  if (startIndex === -1) return "";
  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]!)) {
      endIndex = i;
      break;
    }
  }
  return lines.slice(startIndex, endIndex).join("\n");
}

describe("ci.yml (plan PR 10, slice C)", () => {
  const text = readWorkflow("ci.yml");

  it("has a scheduled trigger with a cron entry", () => {
    const onBlock = sliceOnBlock(text);
    assert.match(onBlock, /schedule:/, "on: declares a schedule trigger");
    assert.match(onBlock, /cron:\s*["']/, "schedule trigger declares a cron entry");
  });

  it("has a check-vendor job gated to schedule/workflow_dispatch only, running check:vendor", () => {
    const job = sliceJob(text, "check-vendor");
    assert.notEqual(job, "", "a check-vendor job exists");
    assert.match(
      job,
      /if:\s*.*github\.event_name\s*==\s*['"]schedule['"].*github\.event_name\s*==\s*['"]workflow_dispatch['"]/s,
      "check-vendor is gated to schedule or workflow_dispatch (R6)",
    );
    assert.match(job, /check:vendor|sync-upstream\.mjs\s+--check/, "runs check:vendor");
  });

  it("runs the tarball smoke script somewhere in the file (blocking leg)", () => {
    assert.match(text, /scripts\/smoke-tarball\.mjs/, "a step invokes scripts/smoke-tarball.mjs");
  });

  it("test-fork is a blocking job (no job-level continue-on-error: true)", () => {
    const job = sliceJob(text, "test-fork");
    assert.notEqual(job, "");
    assert.ok(!hasJobLevelContinueOnError(job), "test-fork must block CI on failure");
  });

  it("canary-npm-latest stays non-blocking (job-level continue-on-error: true)", () => {
    const job = sliceJob(text, "canary-npm-latest");
    assert.notEqual(job, "");
    assert.ok(hasJobLevelContinueOnError(job), "canary-npm-latest is drift-visibility only");
  });

  it("names tests/agent-fallback.test.ts in a comment, or asserts the fork leg runs tests/*.test.ts (R7)", () => {
    const namesInComment = /#.*agent-fallback/.test(text);
    const runsGlob = /node --test .*tests\/\*\.test\.ts/.test(sliceJob(text, "test-fork"));
    assert.ok(
      namesInComment || runsGlob,
      "either a comment names agent-fallback.test.ts, or the fork leg runs the tests/*.test.ts glob",
    );
  });
});
