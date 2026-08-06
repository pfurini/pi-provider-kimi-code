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

/** All top-level job keys in a workflow file (2-space indent, `^  <name>:$`). */
function listJobNames(text: string): string[] {
  const jobKeyPattern = /^  ([A-Za-z0-9_-]+):\s*$/;
  const names: string[] = [];
  for (const line of text.split("\n")) {
    const match = jobKeyPattern.exec(line);
    if (match) names.push(match[1]!);
  }
  return names;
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

describe("release-on-tag.yml (plan PR 10, slice D): publish gated on tag-CI, smoke, fork leg, approved live E2E", () => {
  const text = readWorkflow("release-on-tag.yml");

  it("declares a workflow_dispatch input live_e2e_run_url (required)", () => {
    const dispatchIndex = text.indexOf("workflow_dispatch:");
    assert.notEqual(dispatchIndex, -1, "workflow_dispatch trigger exists");
    const inputsBlock = text.slice(dispatchIndex);
    assert.match(inputsBlock, /live_e2e_run_url:/, "declares a live_e2e_run_url input");
    // The input's `required:` line must be `true`, scoped to right after the key.
    const inputIndex = inputsBlock.indexOf("live_e2e_run_url:");
    const afterInput = inputsBlock.slice(inputIndex, inputIndex + 300);
    assert.match(afterInput, /required:\s*true/, "live_e2e_run_url is required");
  });

  it("finds a publish job that has needs:, environment:, and the npm publish step", () => {
    const jobNames = listJobNames(text);
    const publishJob = jobNames.find((name) => sliceJob(text, name).includes("npm publish"));
    assert.ok(publishJob, "some job runs npm publish");
    const job = sliceJob(text, publishJob!);
    assert.match(job, /needs:/, `${publishJob} job declares needs:`);
    assert.match(
      job,
      /environment:/,
      `${publishJob} job declares environment: (human approval gate)`,
    );
  });

  it("npm publish is unreachable from any job lacking needs:+environment: (only the gated job runs it)", () => {
    const jobNames = listJobNames(text);
    const jobsWithPublish = jobNames.filter((name) => sliceJob(text, name).includes("npm publish"));
    assert.equal(jobsWithPublish.length, 1, "exactly one job runs npm publish");
    const job = sliceJob(text, jobsWithPublish[0]!);
    assert.match(job, /needs:/);
    assert.match(job, /environment:/);
  });

  it("the gated publish job asserts live_e2e_run_url is non-empty before publishing", () => {
    const jobNames = listJobNames(text);
    const publishJob = jobNames.find((name) => sliceJob(text, name).includes("npm publish"));
    const job = sliceJob(text, publishJob!);
    assert.match(job, /live_e2e_run_url/, "publish job references the live_e2e_run_url input");
    assert.match(
      job,
      /(inputs\.live_e2e_run_url\s*==\s*['"]{2}|if\s*\[\s*-z\s*"?\$\{?\{?\s*inputs\.live_e2e_run_url|-z\s*"\$\{\{\s*inputs\.live_e2e_run_url)/,
      "publish job asserts live_e2e_run_url is non-empty",
    );
  });

  it("has a verify-tag-ci job filtering by head_sha (guards against a green branch-head run on a different commit)", () => {
    const jobNames = listJobNames(text);
    const verifyJob = jobNames.find((name) => /verify.*tag.*ci|tag.*ci.*verify/i.test(name));
    assert.ok(verifyJob, "a tag-CI verification job exists");
    const job = sliceJob(text, verifyJob!);
    assert.match(job, /head_sha/, "verify-tag-ci filters CI runs by head_sha");
  });

  it("the publish job's needs: includes a tag-CI job, a smoke job, and a fork-leg job", () => {
    const jobNames = listJobNames(text);
    const publishJob = jobNames.find((name) => sliceJob(text, name).includes("npm publish"));
    const job = sliceJob(text, publishJob!);
    const needsMatch = /needs:\s*(\[[^\]]*\]|(?:\n\s+-\s*\S+)+)/.exec(job);
    assert.ok(needsMatch, "publish job has a parseable needs: block");
    const needsText = needsMatch![1]!;
    assert.match(needsText, /verify.*tag.*ci|tag.*ci.*verify/i, "needs a tag-CI verification job");
    assert.match(needsText, /smoke/i, "needs a smoke job");
    assert.match(needsText, /fork/i, "needs a fork-leg job");
  });

  it("a smoke job and a fork-leg job exist and run the expected scripts", () => {
    const jobNames = listJobNames(text);
    const smokeJob = jobNames.find((name) => /smoke/i.test(name));
    const forkJob = jobNames.find((name) => /fork/i.test(name));
    assert.ok(smokeJob, "a smoke job exists");
    assert.ok(forkJob, "a fork-leg job exists");
    assert.match(sliceJob(text, smokeJob!), /scripts\/smoke-tarball\.mjs/);
    assert.match(sliceJob(text, forkJob!), /setup-pi-fork\.mjs/);
  });
});

describe("release-command.yml (plan PR 10, slice D): idempotent version bump + no auto-dispatch", () => {
  const text = readWorkflow("release-command.yml");

  it("guards npm version with a check comparing package.json's current version to the computed version (R1)", () => {
    assert.match(
      text,
      /require\(['"]\.\/package\.json['"]\)\.version|node -p .*package\.json.*version/,
      "reads package.json's current version to compare",
    );
    assert.match(
      text,
      /if\s*\[\s*"?\$\{?current(_version)?\}?"?\s*!?=\s*"?\$\{?(version|steps\.version\.outputs\.version)\}?"?\s*\]|current_version.*!=.*version/is,
      "compares current version to the computed version before npm version",
    );
  });

  it("guards the release commit with git diff --cached --quiet (R1)", () => {
    assert.match(
      text,
      /git diff --cached --quiet/,
      "guards the commit with git diff --cached --quiet",
    );
  });

  it("does not unconditionally auto-dispatch release-on-tag.yml (R3)", () => {
    const dispatchCalls = [...text.matchAll(/createWorkflowDispatch\(\{[\s\S]*?\}\);/g)];
    const dispatchesReleaseOnTag = dispatchCalls.some((match) =>
      match[0].includes("release-on-tag.yml"),
    );
    assert.ok(
      !dispatchesReleaseOnTag,
      "no createWorkflowDispatch call dispatches release-on-tag.yml automatically",
    );
  });
});
