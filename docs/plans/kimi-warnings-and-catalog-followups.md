# Follow-ups: spurious warnings + catalog-refresh hardening (kimi-override)

## Context

A review of the `feat/k3-steering-addendum` branch fixed the headline defect — a
degraded-catalog warning emitted via `console.warn` from inside a pure model
transform, which painted over the TUI prompt, fired for non-thinking models, and
leaked into SDK output. That fix shipped (commits `a22ba84`..`b5ecc58`): the
notice now routes through Pi's `ExtensionContext.ui.notify` (with a headless
`console.warn`-to-stderr fallback), fires only when a *successfully fetched*
catalog parsed to an empty `modelCatalog` (response-level detection), dedupes once
per degraded episode, and resets on a later healthy refresh.

Four residual items remain. **Issue D is the newest and highest-impact** (a second
spurious warning, four lines on every `pi -p` run) and shares the review's central
theme: *warnings that should not be there, emitted on a raw console channel that
can corrupt the TUI / SDK output.* Issues B and C are small, high-confidence
catalog-refresh hardening. Issue A is a verify-first investigation that may end in
no code change.

**Key domain facts (verified against `tests/fixtures/kimi-coding-v1-models.2026-07-29.json`
and `../pi/packages/ai/src/providers/data/kimi-coding.json`):**
- Pi's builtin `kimi-coding` models are all `api: "anthropic-messages"`
  (`NATIVE_KIMI_API`). The override transport is `"openai-completions"`
  (`OVERRIDE_KIMI_API`), used only in `provider.mode: "kimi-override"` — the mode
  this user runs.
- All Kimi models are `supports_thinking_type: "only"` (always thinking). Only
  `k3`/`k3-256k` carry a `think_efforts` dial; `kimi-for-coding`/`-highspeed` think
  with no effort dial.
- The warning/refresh path runs only in `kimi-override` mode
  (`src/provider-override.ts:36` wires `createKimiRefreshModels`; native mode
  `src/companion.ts:37` does not).

Do the issues in order: **D, then B, then C, then A.**

---

## Issue D — Spurious "native model has api openai-completions" warning (4× on `pi -p`)

**Symptom (see `~/Desktop/kimi-provider-warning-handoff.md`).** Every `pi -p`
invocation using a `kimi-coding` model prints four stderr warnings before output,
one per model id (`k3`, `k3-256k`, `kimi-for-coding`, `kimi-for-coding-highspeed`):

> `[pi-provider-kimi-code] native model "k3" has api "openai-completions", but the
> registered overlay only handles "anthropic-messages"… if it does, file an issue
> against pi-provider-kimi-code.`

Runs succeed (exit 0). Config: `provider.mode = "kimi-override"`. The on-disk
model store (`~/.pi/agent/models-store.json`) shows all four as
`anthropic-messages`, yet the warning reports `openai-completions`.

**Confirmed mechanism (this is a false positive).**
- The warning is emitted by `assertNativeKimiApiMatchesOverlay`
  (`src/models.ts:24-39`), called from `captureNativeSnapshotAndAssert`
  (`src/provider-override.ts:47-83`) at `index.ts:624` (inside `session_start`,
  before `registerKimiProvider`).
- Its purpose: warn when a *native* model's `api` diverges from the overlay's
  `api`, because Pi's composer then silently skips the overlay. It is called with
  `NATIVE_KIMI_API` (`anthropic-messages`) as the expected api.
- In override mode it reads the *composed* provider list:
  `ctx.modelRegistry.getProvider(PROVIDER_ID).getModels()`. That list can be **our
  own `openai-completions` override clones** (`buildOverrideModels`), not native
  models. Pi's builtin kimi models are all `anthropic-messages` (verified), so an
  `openai-completions` model under `PROVIDER_ID` is *definitionally ours*, never a
  foreign native mismatch. Comparing our clones against `anthropic-messages`
  produces the spurious "file an issue" warning — and the message is doubly wrong,
  since in override mode the overlay is `openai-completions`, not
  `anthropic-messages`.
- The existing `isStaleOverrideClones` guard (`src/provider-override.ts:65-79`)
  already recognizes exactly this "read returned our own clones" situation — but it
  is scoped to `mode !== "kimi-override"` (the override→native flip case), so it
  does not catch the override-mode read.
- This warning uses `console.warn`/`console.error` (`src/models.ts:30`,
  `src/provider-override.ts:70`) — the same anti-pattern the degraded-catalog fix
  removed. In a TUI it would paint over the prompt; under `pi -p` it lands on
  stderr (as observed).

**Open sub-question (pin via instrumentation, handoff Q1-Q3, Q5-Q6).** The exact
ordering by which the override clones are already composed at capture time *while
`state.nativeSnapshot` is still falsy* (so the early-return at
`src/provider-override.ts:51` does not fire) is not yet pinned from static reading
alone. Step 1 below resolves it.

**Step 1 — Reproduce + instrument (read-only; do first).**
```bash
mkdir -p /tmp/kimi-repro && cd /tmp/kimi-repro
pi -p -nt --no-session --model kimi-coding/k3 "Reply with the single word: pong" 2>&1
```
Temporarily add a diagnostic log at the top of `captureNativeSnapshotAndAssert`
recording: `state.config.provider.mode`, `Boolean(state.nativeSnapshot)`, and
`nativeModels.map(m => [m.id, m.api])`. Also log entry/exit of
`registerKimiProvider` / `registerKimiOverrideProvider` and any pi-auto-fired
offline refresh, to establish the load → session_start → refresh ordering. Confirm
whether the read models are override clones and whether `state.nativeSnapshot` is
set at that moment. Also check the interactive (TUI) path (`pi 2>err.log`
interactively) to answer whether the warning is emitted and visible there.

**Step 2 — Fix (robust, independent of the exact trigger).** Make capture
clone-aware so it never asserts (or caches) our own override clones as native:
- In `captureNativeSnapshotAndAssert`, treat *any* read where
  `nativeModels.every(m => m.api === OVERRIDE_KIMI_API)` as "these are our clones,
  not a native read" in **both** modes (generalize the existing
  `isStaleOverrideClones` block beyond `mode !== "kimi-override"`): skip the assert
  and skip overwriting `state.nativeSnapshot` (never cache clones as the native
  snapshot). Preserve the existing native→override-flip handling.
- Defense in depth: in `assertNativeKimiApiMatchesOverlay`, skip models whose
  `api === OVERRIDE_KIMI_API` — such a model under `PROVIDER_ID` can only be our
  clone, never the foreign native mismatch this assert exists to catch. Keep the
  genuine check for native mode (a real `anthropic`≠overlay divergence still
  warns).
- Ensure the *true* native snapshot is still captured from a clone-free read. If
  Step 1 shows the first capture already reads clones (so `nativeSnapshot` would
  never get a genuine native value), capture the native list earlier — at the
  first `session_start` read that precedes any override registration — and never
  let a clones-read overwrite it.
- If, after the above, any residual *genuine* mismatch path remains that should
  reach the user, route it through `state.notify` (the mode-aware channel added
  for the degraded-catalog notice), **not** `console.warn`/`console.error`.

**Tests.** In `tests/extension-registration.test.ts` (or
`tests/mode-transition.test.ts`), add a kimi-override case that drives
load → `session_start` in the order Step 1 reveals and asserts **zero**
`console.warn`/`console.error` output while the override is registered, and that
`state.nativeSnapshot` holds `anthropic-messages` models (never clones). Capture
`console.warn` the way the existing degraded-catalog tests do.

---

## Issue B — Catalog freshness TTL far more aggressive than Pi's

**Problem.** `CATALOG_FRESHNESS_TTL_MS = 5 * 60_000` (`src/catalog.ts:39`). Pi's
generic overlay uses 4 h (`REMOTE_CATALOG_REFRESH_INTERVAL_MS` in
`../pi/packages/coding-agent/src/core/remote-catalog-provider.ts`). The `/model`
selector refreshes **without** `force`
(`../pi/…/interactive/components/model-selector.ts:162`), so the freshness gate at
`src/catalog.ts:330-337` is the only thing preventing a network refetch on each
`/model` open. At 5 min, any open >5 min after the last check refetches.

**Decision (owner): raise to ~30 min.**
- `src/catalog.ts:39` → `CATALOG_FRESHNESS_TTL_MS = 30 * 60_000`; update the
  adjacent comment to state the window and that `force`/`/models` bypasses it.

**Blast radius.** Tests use the constant symbolically
(`tests/catalog-refresh.test.ts:23`, and `Date.now() - CATALOG_FRESHNESS_TTL_MS - 1`
fixtures), so the value change does not break them. Grep to confirm no literal
`300000`/`5 * 60_000` assertions exist.

---

## Issue C — Transient catalog failures cause a refetch storm and stay silent

**Problem.** On a transient failure the refresh returns `cachedModels` **without
persisting a `checkedAt` bump and without throwing**, so (1) `checkedAt` never
advances → the freshness gate never trips while the endpoint is failing → every
`/model` open refetches and re-fails; and (2) no throw → Pi's `models.refresh()`
records no error → the `/model` panel never shows its "Could not refresh…; showing
cached models" line. Pi's generic overlay does the opposite (persist `checkedAt`,
then throw) with an explicit "stops a refetch storm" comment.

**Affected branches in `src/catalog.ts` (current line numbers):**
- `397-402` — network/timeout/abort `catch` → returns `cachedModels`.
- `413-416` — `!response.ok` (5xx/429/403/402) → drains body, returns `cachedModels`.
- `394` — 401 whose forced-refresh did not rotate the token → returns `cachedModels`.
- `421-427` — 200 whose body failed to parse as JSON → returns `cachedModels`.

**Do NOT touch:**
- `405-411` — the 304 branch already persists `checkedAt` (success; no throw).
- `434-465` — the 200-with-empty-catalog path: a *successful* refresh already owned
  by the degraded-catalog **notice** (`notifyCatalogMetadataMissing`). Must not
  also throw.

**Decision (owner): persist `checkedAt` + throw** on the four failure branches.
Per branch:
1. Persist a metadata-only bump that preserves the last valid snapshot (mirror the
   304 branch spread — §6 "keep the last valid snapshot"):
   ```ts
   await context.publish({
     persist: { ...(context.stored ?? { models: [] }), checkedAt: Date.now() },
   });
   ```
2. Replace `return cachedModels;` with `throw new Error(...)` carrying an
   actionable, status-tagged message (HTTP status for `!response.ok`;
   network/timeout for the catch; "catalog response was not JSON" for the parse
   failure; "authentication could not be refreshed" for the 401).

**Why the throw is safe (verified).** Pi-ai runs each provider's `refreshModels`
inside `Promise.all` with a per-provider `try/catch` that captures the error into
`errors.set(provider.id, …)` (`../pi/packages/ai/src/models.ts:397-430`). The throw
is isolated (other providers unaffected), lands in `result.errors` (→ the
model-selector's error line), and the background `startModelRefresh`
(`index.ts:508`) discards the result so `session_start` does not nag. The offline
restore phase returns cached models in a prior invocation and never reaches these
branches, so cached models are already shown when the online phase throws. Note the
`context.publish` is awaited before the throw, so the `checkedAt` bump persists.

**Tests (`tests/catalog-refresh.test.ts`).** Extend the existing online-refresh /
failure-path harness (`fakeContext`, `catalogBody`, `makeState`). For a 500, a
network throw, a 401-no-rotate, and a non-JSON 200: assert the refresh **rejects**
and a `publish` advanced `checkedAt` while `models` (and `etag`, when stored) are
unchanged. Add a freshness test proving a subsequent non-forced refresh within the
TTL is gated (no second fetch) — the storm is actually stopped.

---

## Issue A — `thinking:{disabled}` to an always-thinking model (degraded-state edge)

**Status: VERIFY FIRST; code change may be unnecessary.**

**Why this is narrow.** For `supports_thinking_type: "only"` models the wire is
already kept valid in the normal (healthy-catalog) case by existing, unchanged
code: `resolveThinkingLevel` (`src/payload.ts:93-101`) coerces "off" → "low" for
`"only"` models, and the `effortSupported` gate (`src/payload.ts:767-768`) strips
any unsupported effort. So `kimi-for-coding`/`-highspeed` always send a valid
`thinking:{type:"enabled"}` with no effort field; picking low/med/high are
cosmetically redundant but functionally identical.

**The only residual gap** is the *degraded* state: when the catalog is unavailable,
`buildKimiRequestModelConfig` (`src/stream.ts:243-244`) leaves
`supportsThinkingType` **`undefined`** for a reasoning model, so `resolveThinkingLevel`
does not coerce; if the user manually selects "off" on `kimi-for-coding-highspeed`
in that window, the payload emits `thinking:{type:"disabled"}`
(`src/payload.ts:779`/`785`) to a model the API knows is thinking-only. (The
selector offers "off": with no map, `getSupportedThinkingLevels`,
`../pi/packages/ai/src/models.ts:902`, returns `off/minimal/low/medium/high`.)

**Step 1 — Verify the premise (blocking, needs a live Kimi credential).** Determine
whether the Kimi API actually **rejects** `thinking:{type:"disabled"}` for
`kimi-for-coding-highspeed`. Reuse `tests/live-*.test.ts` / `scripts/e2e/` (they
gate on `KIMI_*` env) or a direct `curl` to
`POST https://api.kimi.com/coding/v1/messages` (the override endpoint) with
`thinking:{type:"disabled"}` and `model: kimi-for-coding-highspeed`; record the
status/body. Use the current date in any search.

**Step 2 — Decide:**
- **If tolerated:** close with no code change; document that "off" is a harmless
  no-op for thinking-only models and that the degraded path was verified safe on
  <date> (a comment near `src/payload.ts:93-101`).
- **If rejected:** add a minimal guard. Preferred: in `buildKimiRequestModelConfig`
  (`src/stream.ts:243`), when the catalog is unavailable, fall back
  `supportsThinkingType: "only"` for reasoning Kimi models (all Kimi models are
  thinking-only in the catalog), so the existing off→low coercion applies — note
  the family assumption (revisit if Kimi ships a `"both"` model). Alternative: a
  symmetric guard in `normalizeKimiPayload` mirroring the `supportsThinkingType ===
  "no"` guard at `src/payload.ts:756`, forcing `type:"enabled"` when the model
  reasons and thinking-type is unknown. Add a payload test asserting no
  `thinking:{type:"disabled"}` for a reasoning model with `supportsThinkingType:
  undefined`.

**Do NOT** give these models an all-null `thinkingLevelMap`: verified that
`getSupportedThinkingLevels` (`../pi/packages/ai/src/models.ts:902`) returns `[]`
for an all-null map → an **empty thinking selector**. Investigated and rejected
during the review.

---

## Noted, no action (awareness only)

The branch ships `k3-engineering-discipline` as a **default-on** prompt addendum
(`src/prompt-addenda.ts`, `defaultEnabled: true`) on evidence from the external
`kimi-k3-reliability-benchmark` harness rather than the documented D9 path
(`src/prompt-ab.ts` A/B vs a non-K3 control). This is an explicit **owner decision**
(commit `4c55cec`), documented in the entry's `rationale`. Governance note, not a
defect.

---

## Verification (end-to-end)

From repo root:
- `npm test` — full suite (`node --test tests/*.test.ts`; baseline 642 pass / 0
  fail / 16 skipped).
- `npm run check` — `tsc --noEmit` (main + vendor). `npm run lint` — `oxlint`.
- Targeted: `node --test tests/extension-registration.test.ts` (D),
  `node --test tests/catalog-refresh.test.ts` (B, C),
  `node --test tests/payload.test.ts` (A guard, if added).

Issue-specific:
- **D:** the repro from Step 1 (`pi -p … kimi-coding/k3`) prints **no**
  `[pi-provider-kimi-code]` api-mismatch lines after the fix; the new
  registration test proves zero console output and a native (`anthropic-messages`)
  `state.nativeSnapshot`.
- **B/C:** the `catalog-refresh` tests prove the TTL gate and the failure-path
  `checkedAt` persist + throw + no-refetch-within-TTL.
- **A:** the live probe result is the verification; if a guard is added, a payload
  unit test proves `thinking.type !== "disabled"` for unknown thinking-type.

## Key references (`../pi`)
- `packages/coding-agent/src/core/remote-catalog-provider.ts` — Pi's 4 h interval
  and the persist-`checkedAt`-then-throw pattern (template for C).
- `packages/ai/src/models.ts:397-430` — per-provider `try/catch` proving C's throw
  is isolated / captured into `result.errors`.
- `packages/ai/src/models.ts:902` (`getSupportedThinkingLevels`) — all-null map →
  empty selector (do-not-do for A).
- `packages/ai/src/providers/data/kimi-coding.json` — builtin kimi models are all
  `anthropic-messages` (grounds D's "openai clones are ours" conclusion).
- `packages/coding-agent/src/modes/interactive/components/model-selector.ts:162` —
  `/model` refreshes without `force` (why B's TTL matters).
