# Upstream interfaces (vendored kimi-code modules)

Every upstream symbol this package depends on from the vendored kimi-code
modules, its signature at the manifest pin
(`7c919f0376c0331d0d057ef3643c7adcc2c55802`, kimi-code 0.33.0), and what breaks
if it changes. When `check:vendor` or `tests/vendor-drift.test.ts` flags a
checksum change, re-audit the affected rows here.

The vendored files are byte-verbatim (`src/vendor/kimi-code/`); the resolution
shims beside them (`_base/errors/errors.ts`, `kosong/protocol/errors.ts`,
`kosong/contract/errors.ts`, `kosong/contract/message.ts`,
`kosong/contract/provider.ts`, `oauth/types.ts`) are our code and satisfy the
`#/...` and `./types` imports the vendored files carry.

**Strip-safety (runtime loadability).** This package runs `.ts` under Node's
type-strip loader (no transpile step), and the verification gate does the same
(`node --test tests/*.test.ts`). Five of the six vendored files load cleanly and
ARE consumed at runtime; only `reasoning-key.ts` is **not** loadable because it
uses a TypeScript parameter property (see its row below). `vendor/manifest.json`
records a `stripSafe` flag per entry. A future implementer wiring a
not-yet-consumed vendored file (e.g. the oauth pair for D5) can rely on
`stripSafe: true` meaning "safe to import at runtime as-is".

## `kosong/provider/providers/kimi/kimi-schema.ts`

- `normalizeKimiToolSchema(schema: Record<string, unknown>): Record<string, unknown>`
  — dereferences local `$ref`s (inlining `$defs`/`definitions`), then completes
  missing `type` fields from enum/const/structural keys. The Kimi tool endpoint
  dialect. **Consumer:** `src/tool-schema.ts` adapter (PR 5 commit 2) runs it
  first, then applies size-safety dedup only if the tool still exceeds the
  server per-tool limit.
- `derefJsonSchema(schema): Record<string, unknown>` — the deref half, reused by
  the oracle comparator to canonicalize both sides before diffing.
- Imports `Error2` (`#/_base/errors/errors`) and `ProtocolErrors`
  (`#/kosong/protocol/errors`). **Breaks if:** either shim drops
  `codes.PROVIDER_API_ERROR` or the `Error2(code, message)` 2-arg shape.

## `kosong/provider/providers/kimi/kimi-errors.ts`

- `classifyKimiQuotaError(error: unknown): APIProviderQuotaExhaustedError | undefined`
  — reads a raw SDK error structurally (`status === 429`, structured
  `error.code`/`error.type` `exceeded_current_quota_error`, or billing-wording
  message patterns) and returns a quota verdict, else `undefined`. **Consumer:**
  `src/auth.ts` quota-429 branch (PR 5 commit 3). **Breaks if:** the shim's
  `APIProviderQuotaExhaustedError` 4-arg constructor
  `(message, requestId?, retryAfterMs?, traceId?)` changes, or `parseRetryAfterMs`
  / `parseTraceId` stop reading a `headers.get(name)` object.
- The bridge must read only the returned value's presence/fields, never its
  class position (the shim flattens `APIStatusError → ChatProviderError → Error2`
  to a plain `Error` subclass; no `instanceof APIStatusError` anywhere).

## `kosong/provider/bases/tool-call-id.ts`

- `sanitizeToolCallId(id: string, maxLength?: number): string` — replaces unsafe
  chars with `_`, truncates to `maxLength`.
- `normalizeToolCallIdsForProvider(messages: Message[], policy: ToolCallIdPolicy): Message[]`
  — history-wide id rewrite keeping `toolCalls[].id` ↔ `toolCallId` consistent
  and unique after truncation collisions. **Consumer:** the wire↔kosong bridge in
  `src/payload.ts` / `src/tool-call-id.ts` (PR 5 commit 3), scoped to
  `openai-completions`. **Breaks if:** the `Message` shim
  (`{ toolCalls: ToolCall[]; toolCallId?: string }`) or `ToolCallIdPolicy`
  (`{ normalize; maxLength? }`) shape changes, or `BugIndicatingError` loses its
  1-arg constructor.

## `kosong/provider/bases/openai/reasoning-key.ts`

- `KNOWN_REASONING_KEYS` = `["reasoning_content", "reasoning_details", "reasoning"]`;
  `DEFAULT_REASONING_KEY = "reasoning_content"`.
- `extractReasoning(source, explicitKey?): { key; value } | undefined`.
- `class ReasoningKeyDialect` — `observe(source)` learns the inbound key,
  `outboundKey()` echoes it (explicit ?? detected ?? default). No imports.

  **Observe + echo — WIRED (R2, as-built).** Both halves of the dialect run at
  runtime. Outbound: `src/payload.ts`'s preserved-thinking back-fill reads the
  per-factory `reasoningKey` threaded through `NormalizeKimiPayloadContext` from
  `KimiRuntimeState.reasoningKey`, falling back to `DEFAULT_REASONING_KEY` so an
  absent field is fail-closed (B4). Inbound: the streaming overlay
  (`src/stream.ts`) observes the wire key the peer actually spoke and writes it
  onto factory state, so the next turn echoes it. The seam is per-factory (never
  module-global, plan §667-669), so interleaved factories/endpoints cannot
  cross-contaminate the dialect.

  We do NOT instantiate the vendored `ReasoningKeyDialect` class: it is not
  strip-safe (its parameter-property constructor is rejected by Node's strip-only
  loader — see the contract-test row below), so importing it at runtime would
  break the gate. Instead `src/runtime-state.ts` re-declares
  `KNOWN_REASONING_KEYS`/`DEFAULT_REASONING_KEY` (pinned to the vendored values by
  a drift tripwire in `tests/vendor-drift.test.ts`), and the overlay implements
  the same observe→echo behavior directly. Because Pi's parser already runs the
  vendored priority scan for us (next paragraph), a class instance would only
  re-detect the single key Pi handed us — no behavior is lost.

  **`ReasoningKeyDialect` contract test — WIRED (R2 item (a),
  `tests/vendor-drift.test.ts`).** `reasoning-key.ts` uses a TypeScript *parameter
  property* (`constructor(private readonly _explicitKey?: string)`), which Node's
  strip-only type loader — the loader the verification gate uses
  (`node --test tests/*.test.ts`) — rejects on a direct `import`
  (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`), so `stripSafe: false` in the manifest. The
  contract test therefore does NOT import the file: it reads its bytes, patches ONLY
  that one constructor into an equivalent plain field+assignment in memory, strips
  the remaining type syntax with `node:module`'s built-in `stripTypeScriptTypes` (a
  Node builtin — no network, no esbuild, the gate stays flagless), and loads the
  result via a `data:` URI. This exercises the real vendored `observe`/`outboundKey`
  method bodies (priority scan, explicit-key pinning, detected-key echo, default
  fallback, non-object guard) plus the `DEFAULT_REASONING_KEY === "reasoning_content"
  === KNOWN_REASONING_KEYS[0]` coupling that `index.ts` seeds. The on-disk file stays
  byte-verbatim (I9); the SHA-256 assertion still guards it, and a `patched !== src`
  assertion is a second tripwire if a re-vendor reshapes the constructor line. The
  data-URI load works because `reasoning-key.ts` is import-free — it is NOT a general
  loader for vendored files that carry `#/` imports.

  **Inbound observation — WIRED (R2).** `StreamOptions.onResponse` /
  `after_provider_response` expose only `{status, headers}`, but the overlay does
  not need the raw body: Pi's `openai-completions` parser records the winning wire
  reasoning field name verbatim in every thinking block's `thinkingSignature`
  (upstream pi-ai `api/openai-completions.ts:499-506`), and that reaches the
  overlay on each streamed event's `partial` message. `src/stream.ts`'s
  `observeReasoningKey` reads it as the stream flows and writes
  `state.reasoningKey`, flipping the dialect to `"reasoning"` (or any other known
  key) for a peer that speaks it. It is gated to `openai-completions` and
  validated against `KNOWN_REASONING_KEYS`: on `anthropic-messages`
  `thinkingSignature` is an opaque encrypted payload, not a field name, and one
  factory serves both protocols (review I6). No fork change and no §8 middleware
  is required.

## `oauth/identity.ts` and `oauth/constants.ts`

Vendored for provenance and future consolidation; `src/device.ts` already
carries an independent adaptation, so nothing imports these two under the
NodeNext main compile in PR 5 (they are typechecked under
`tsconfig.vendor.json`). Key symbols: `createKimiDeviceHeaders`,
`createKimiUserAgent`, `createKimiDefaultHeaders`, `parseKimiCodeCustomHeaders`,
`KIMI_CODE_PLATFORM` (identity.ts); `KIMI_CODE_FLOW_CONFIG`,
`DEFAULT_KIMI_CODE_OAUTH_HOST` (constants.ts). They import `./types` (our shim:
`DeviceHeaders`, `OAuthFlowConfig`) and node builtins only.
