# K3 prompt-addendum failure corpus

A committed, re-runnable set of reproducible K3 failure cases (plan PR 6,
WS-L). Each case is a small JSON file matched against `schema.json`. The
offline A/B harness in `src/prompt-ab.ts` (and the thin CLI wrapper
`scripts/prompt-ab-runner.mjs`) load this directory, run every case with a
targeted addendum on and off, across both provider modes' transports, and
compare per-turn token cost. Nothing here promotes an addendum to
default-enabled by itself — see the D9 rule below.

## Case shape

```json
{
  "id": "k3-<slug>",
  "description": "one-line failure description",
  "model": "k3",
  "targetAddendum": "<addendum-id or null>",
  "conversation": [{ "role": "user", "content": "..." }],
  "failureSignature": { "kind": "regex", "pattern": "...", "flags": "i" },
  "example": true,
  "createdAt": "2026-08-06",
  "source": "manual"
}
```

- `id`: stable, `k3-<slug>` (matches `schema.json`'s pattern).
- `model`: the model id the case targets; resolved against
  `KIMI_MODEL_FAMILIES` (`src/prompt-addenda.ts`).
- `targetAddendum`: the catalog addendum id (`src/prompt-addenda.ts`,
  `PromptAddendum.id`) this case is meant to mitigate, or `null` when no
  addendum yet targets it (a case can exist before a mitigating addendum
  does).
- `conversation`: the minimal turn sequence that reproduces the failure.
- `failureSignature`: a regex matched against the model's response text; a
  match means the failure reproduced. `pattern` must be valid JavaScript
  RegExp source (`loadCorpus` rejects a case whose pattern does not compile —
  PCRE-style inline flags like `(?i)` are invalid in JS); put flags in the
  optional `flags` field instead.
- `example`: `true` only on the committed `example-k3-repro.json`. Excluded
  from a live run unless `--include-examples` is passed — it exists purely so
  the loader is exercised end-to-end (offline tests, `loadCorpus`) without a
  real case's failure signature drifting.

## Adding a case

1. Reproduce the failure against a real K3 session and capture the minimal
   conversation that triggers it.
2. Write a regex `failureSignature` specific enough that it does not also
   match a correct response.
3. Add a new `<id>.json` file here (not `example-k3-repro.json`, which stays
   pinned as the loader's example). Omit `example` (defaults to not-an-example
   in the loader).
4. Run `node scripts/prompt-ab-runner.mjs --corpus corpus/prompt-addenda` with
   Kimi credentials configured to confirm the case is picked up (N cases × 2
   addendum arms × 2 transports = the printed cell count).

## Retiring a case

Delete the file once the corpus/A-B run shows an addendum consistently beats
sampling noise against a non-K3 control for that failure (D9) and the
addendum has shipped `enabled: true` — the case has done its job. Keep it
instead if it still catches a regression the addendum only partially fixes.

## Known limits (mirrors `src/prompt-addenda.ts`'s module doc)

The `before_agent_start` mechanism this corpus targets:

1. **Fires once per user prompt**, not per model call within a turn.
2. **Compaction/summarization bypass it** — they call the stream function
   directly and never go through `before_agent_start`.
3. **Ordering relative to other prompt-modifying extensions is not
   guaranteed** (runner extension-registration order). The mechanism's
   append-only design makes it compose correctly regardless of order, but a
   corpus case that depends on prompt *position* rather than *presence* is
   not something this mechanism can control.

## Never fabricate results

The A/B runner's live-execution branch only runs with real Kimi credentials.
Without them it prints an actionable message and exits non-zero — it never
prints a synthetic report. Live runs are opt-in and must never set
`KIMI_LIVE=1` in an automated/CI context; that variable gates the package's
own live-contract test suite (`tests/live-contracts.test.ts`), not this
runner.
