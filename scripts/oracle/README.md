# Hermetic wire-faithfulness oracle (WS-E I8)

Holds the **override-mode** (`openai-completions` / kimi transport) request wire
to parity with the real pinned kimi-code v2 provider. The fixtures under
`tests/fixtures/oracle/` are the exact chat-completions bodies the upstream
provider would POST for a set of scripted conversations, captured with **no
network**. `tests/oracle-parity.test.ts` drives our override pipeline (pi-ai's
`openai-completions` serializer + `normalizeKimiPayload`) over the
semantically-identical Pi `Context` and asserts a match, modulo a documented
nonmandatory-field allowlist.

Scope: **override mode only.** Native `anthropic-messages` is out of scope by
design — a diff there is a protocol difference, not a faithfulness bug.

## How the capture stays hermetic (and R7's corrected premise)

Reconciliation note R7 assumed the driver would "resolve `openai`/`zod` inside
the checkout's own `node_modules`." **That premise does not hold:** the kimi-code
checkout at `/Users/paolof/Developer/ai/kimi-code` is an *uninstalled* pnpm
workspace — no `node_modules`, no `dist`. What we actually do:

- `scripts/oracle/upstream-entry.mjs` imports the real provider from the checkout
  via a `#kimi/*` alias and is **bundled by esbuild**. The `#/*` and `#kimi/*`
  aliases resolve to `<checkout>/packages/agent-core-v2/src` at bundle time.
- `openai` (the only third-party value import on the serialization path) is
  bundled **in from THIS package's `node_modules`** via `NODE_PATH` at bundle
  time. It is never added as our dependency and never resolved from the checkout.
  The "no LLM SDK dependency" invariant is preserved.
- The provider issues its request through a **stubbed client**: it assembles the
  body, calls `chat.completions.create`, and we record the body before anything
  leaves the process. The stub returns an immediately-complete stream.

The bundle is a build artifact under `scripts/oracle/.build/` (gitignored,
rebuilt from the checkout). Only the captured, canonicalized **fixtures** are
committed — never upstream source beyond the six vendored files.

## Building the bundle

```sh
SRC=/Users/paolof/Developer/ai/kimi-code/packages/agent-core-v2/src
NODE_PATH="$(pwd)/node_modules" npx --yes esbuild@0.24.0 scripts/oracle/upstream-entry.mjs \
  --bundle --platform=node --format=esm \
  --alias:#kimi="$SRC" --alias:#="$SRC" --external:node:* \
  --outfile=scripts/oracle/.build/upstream.bundle.mjs
```

Pin the version and pass `--yes` — a bare `npx esbuild` can resolve to nothing
and fail with `command not found`.

`generate.mjs` fails with these instructions if the bundle is absent. esbuild is
intentionally **not** a package dependency (keeps the tree free of a bundler);
CI installs it ephemerally for the regeneration job.

## Regenerating fixtures

```sh
node scripts/oracle/generate.mjs /Users/paolof/Developer/ai/kimi-code
```

The checkout-path argument is optional; when given, it is used only to assert the
manifest pin is reachable in that checkout (no path is recorded in metadata).
Regenerate on every vendor-pin advance so upstream wire changes surface as
fixture diffs.

## Determinism (CI double-regen)

```sh
node scripts/oracle/check-clean.mjs /Users/paolof/Developer/ai/kimi-code
```

Regenerates twice and requires the second run byte-identical (fixtures AND
metadata). Determinism is why the metadata carries **no timestamps** and every
key is sorted.

## Canonicalization rules (R7)

Applied by `canonicalize.mjs` to both the fixture and our live body before the
comparison, so only semantic wire differences surface:

1. **Sort every object key** recursively (arrays keep order — order is semantic).
2. **Dereference each tool's `function.parameters`** JSON Schema, inlining local
   `$ref`/`$defs`. This makes our size-safety dedup post-pass (R1, which may
   re-introduce `$defs`) compare equal to upstream's fully-inlined
   `normalizeKimiToolSchema` output. `parameters` is a **mandatory** field:
   dereferencing is a canonicalization, never an allowlist waiver (I13).
3. **No volatile fields** exist in a chat-completions request body (no
   timestamps, no request/trace ids); volatility is handled in metadata by
   omitting timestamps entirely.

## Nonmandatory-field allowlist (I13)

The parity test strips a **closed set of nonmandatory** fields from both sides —
OpenAI-serializer defaults pi-ai emits that the official kimi client omits and
the server ignores:

- top-level `store` (pi-ai: `store: false`; upstream: absent)
- per-tool `function.strict` (pi-ai: `strict: false`; upstream: absent) —
  applies wherever a tool is declared on the wire: the top-level `tools`
  array or a mid-conversation `messages[].tools` deferred-tool declaration

A §4.4 No/Verify normalization can **never** be allowlisted. When the oracle
surfaces a *mandatory* divergence, the fix is to close it in
`normalizeKimiPayload` (as the null-assistant-content omission was), not to
allowlist it.

## Corpus and dual authoring

Each conversation exists in two hand-authored representations that must
correspond:

- kosong (upstream) side: `scripts/oracle/conversations.mjs`
- Pi `Context` side: `PI_CONTEXTS` in `tests/oracle-parity.test.ts`

The two independent authorings are what let the oracle catch *assembly* drift,
not just leaf-conversion drift. Current corpus: `system-tools-user-text`,
`multi-turn-tool-result`, `thinking-reasoning-echo` (top-level `thinking` object
+ `reasoning_content` back-fill), `image-inline-user` (inline data-URL image on
the override path), `builtin-dollar-tool` (`$`-prefixed tool collapses to a
bare `builtin_function` declaration), `deferred-tools-message` (mid-conversation
`messages[].tools` declaration, synthesized as a `{role:"system", tools:[...]}`
message right after the tool result that unlocked it), `oversized-tool-call-id`
(a >64-char tool-call id truncated identically on both sides via the shared
vendored `sanitizeToolCallId`). The oracle-parity suite also asserts these two
corpora name the same conversations.
