# Release checklist — 0.7.0

Plan PR 10 ships the release *machinery and gating* only: the pre-bumped
0.7.0 state (`package.json`/`PROVIDER_VERSION`), the gated workflows
(`release-command.yml`, `release-on-tag.yml`), the offline tests that guard
them, and the opt-in live E2E suite. It performs **no publish, no tag, no
workflow trigger, no live run**. The steps below are the owner's release-day
checklist — they need live credentials and npm publish rights this PR
intentionally does not exercise.

## Step 0 (one-time, before the first 0.7.0 release): configure the GitHub Environment

`release-on-tag.yml`'s `publish` job declares `environment: release-live-e2e`.
GitHub treats a first-use environment as **unprotected** until it is
explicitly configured — the `environment:` gate is a no-op until this step is
done. In the repo's Settings → Environments, create `release-live-e2e` and
add at least one required reviewer. This is a one-time setup step, not
per-release.

## Release-day steps

1. **Merge the branch to `main`; confirm CI green on the merge commit.**
   `ci.yml`'s `test-fork` job (blocking) must pass, including the tarball
   smoke step.

2. **Run the local packed-tarball smoke:**

   ```
   node scripts/smoke-tarball.mjs
   ```

   Recorded output from the implementation run (plan PR 10, slice B):

   ```
   [smoke-tarball] packing /Users/paolof/Developer/ai/pi-provider-kimi-code
   [smoke-tarball] tarball: pi-provider-kimi-code-0.7.0.tgz (44 entries)
   [smoke-tarball] installing pi-provider-kimi-code-0.7.0.tgz into <scratchpad>/tarball-smoke/install (--omit=peer)
   added 82 packages in 1s
   [smoke-tarball] entry parses: ok (38/39 installed .ts files)
   [smoke-tarball] installed package: 44 files under <scratchpad>/tarball-smoke/install/node_modules/pi-provider-kimi-code
   [smoke-tarball] tarball pi-provider-kimi-code-0.7.0.tgz: 44 files, 107434 bytes
   [smoke-tarball] OK — packed-install smoke passed
   ```

   (38/39 is expected — `reasoning-key.ts` is a documented, manifest-flagged
   exception; see `vendor/manifest.json`'s `stripSafe` field and
   `docs/upstream-interfaces.md`.)

3. **Run the live E2E suite with real credentials** and record the run URL:

   ```
   KIMI_LIVE=1 KIMI_LIVE_BEARER="$(…)" node --test tests/live-contracts.test.ts tests/live-e2e.test.ts
   ```

   This is the "approved live E2E run" the `publish` job's
   `live_e2e_run_url` input asserts non-empty. Record both the run's URL
   (if run in CI via `workflow_dispatch`) or a durable local log, and the
   full tap output.

4. **Trigger the release: dispatch `release-command.yml` via
   `workflow_dispatch`** with `release_type: minor` and `ref` left at its
   default (`main`), producing tag `v0.7.0` on main's tip — the exact commit
   whose CI just went green in step 1. `create-tag`'s idempotency guard (R1)
   means this is safe even though `package.json` is already at `0.7.0` from
   this PR's pre-bump — it skips `npm version` and the commit, and still
   creates and pushes the tag.

   Do **not** use the `!release minor` PR-comment path here: `create-tag`
   tags `pr.head.ref` (the PR branch tip), not `main`. `verify-tag-ci`
   (`release-on-tag.yml`) requires a successful `ci.yml` run whose
   `head_sha` equals the tag's commit exactly — after step 1's merge, that
   run only exists for main's merge commit, not for a PR branch tip. The
   comment path is fine mid-development (releasing a PR branch before
   merge); it is the wrong tool for the post-merge 0.7.0 release.

5. **Confirm `ci.yml` is green on the tag's exact commit** (main's merge
   commit from step 1 — not just the branch head at some earlier point).

6. **Approve the `release-live-e2e` GitHub Environment and dispatch
   `release-on-tag.yml`** (`workflow_dispatch`) with `tag: v0.7.0` and
   `live_e2e_run_url` set to the step-3 run URL. `verify-tag-ci`, `smoke`,
   and `fork-leg` must all succeed before `publish` becomes reachable; the
   environment approval and the `live_e2e_run_url` non-empty assertion are
   the human-approval gate.

7. **Verify `npm publish` + the GitHub release.** Post-publish, install the
   package from npm in a scratch directory and re-run the smoke against it
   (same shape as step 2, against the published tarball instead of the
   local pack).

## What stays undone in plan PR 10, and why

| Item                              | Why it is not done here                                          |
| ------------------------------------ | --------------------------------------------------------------------- |
| `npm publish`                        | Needs npm publish rights + OIDC trust; this PR ships gating, not a publish |
| `git tag v0.7.0`                    | Tagging is a release-day act on `main`, not on a feature branch      |
| Dispatching `release-on-tag.yml`    | Requires the approved live E2E run (step 3) and environment approval  |
| `KIMI_LIVE=1` live test run          | Needs a real Kimi Code credential; never set in this PR's verification |
| Configuring `release-live-e2e` reviewers | One-time GitHub Environment setup (step 0), owner-only permission |
