# Architecture: pi-provider-kimi-code

A Pi extension that adds a **companion** middleware layer around Pi's built-in `kimi-coding`
provider, plus an explicit opt-in transport (`kimi-override`) that matches the official
`kimi-code` CLI's own wire shape. Fork-only (design decision D1): the package requires the Pi
fork build carrying the WS-P/WS-Q `composed-default-stream-fn` capability marker; see the README
[Fork requirement](../README.md#fork-requirement) section and `src/fork-capabilities.ts`.

## Overview

Pi's built-in `kimi-coding` provider owns models, OAuth login, the API key, and the base URL. This
package never replaces that. `KimiCode()` registers one of two mutually-exclusive overlays,
selected by `provider.mode` (never inferred from anything else — design decision D3):

- **`native` (default).** `registerNativeKimiOverlay` (`src/companion.ts:37-42`) registers only
  `{api: NATIVE_KIMI_API, streamSimple}` — no `models`, `oauth`, `apiKey`, or `baseUrl`. Pi's
  composer overlays this on the native provider's own registration field-for-field; every model,
  header, and base URL native Pi already had stays exactly as-is (§4.2). This is the parity
  baseline: uninstalling the package returns the session to Pi's own native behavior with nothing
  left behind.
- **`kimi-override` (explicit opt-in, D2/D3).** `registerKimiOverrideProvider`
  (`src/provider-override.ts:21-38`) snapshots the native model list once per session (R6, before
  the first override registration — reading it again afterward would clone the override's own
  clones), then clones every native model onto the single `openai-completions` transport at
  `/coding/v1` with `compat.deferredToolsMode: "kimi"` (`src/models.ts` `cloneModelForOverride`).
  Native OAuth/API-key auth is reused unchanged — the override registers no `oauth`/`apiKey`
  either (§4.2 "E1").

Both overlays route every request through the same factory-owned stream closure
(`createKimiStreamSimple(state)`, `src/stream.ts`), dispatching on the **request model's own
canonical `api`** (`anthropic-messages` for native, `openai-completions` for override) — never a
module-global protocol flag, never a custom `kimi-*` api id (WS-A item 1). That closure:

- gates unsupported inline image formats and uploads oversized ones to Kimi's `/v1/files` endpoint
  as `ms://` references (`src/payload.ts`, `src/image-*.ts`)
- normalizes the wire payload (`normalizeKimiPayload`, see [Fail-closed overlay
  ownership](#fail-closed-overlay-ownership-b4) below) — role mapping, tool-call-id capping, tool
  schema normalization, thinking/effort mapping, generation overrides
- applies the resolved identity mode's headers (`resolveKimiIdentityHeaders`, see
  [Headers](#headers) below)
- captures the response `x-trace-id` for troubleshooting (`state.lastTraceId`; not yet surfaced in
  any UI or log — see the README Troubleshooting section)
- retries exactly once on a 401 via a forced OAuth refresh (`src/auth.ts`)
- suppresses Kimi's synthetic `(Empty response: ...)` text blocks from the stream

## File Structure

```
pi-provider-kimi-code/
├── package.json               # Extension manifest (pi.extensions field)
├── index.ts                   # Facade: config load/save, /kimi-settings, wiring
├── src/
│   ├── constants.ts           # CLIENT_ID, endpoints, PROVIDER_VERSION, canonical api ids
│   ├── runtime-state.ts       # KimiRuntimeState: one instance per KimiCode() factory (WS-F)
│   ├── config.ts              # KimiCodeConfig schema, layered load, migration notices
│   ├── companion.ts           # native overlay registration + before_provider_* hooks (B3)
│   ├── provider-override.ts   # kimi-override registration + native-snapshot/assert lifecycle
│   ├── catalog.ts             # store-backed refreshModels (WS-C): GET /v1/models, persist
│   ├── models.ts              # model building + snapshot/override-merge helpers
│   ├── auth.ts                # purpose-based auth resolution, forced 401 refresh, error class
│   ├── device.ts               # device id + the D5 mode-gated identity resolver
│   ├── identity-modes.ts      # D5 identity truth table (mode × request class)
│   ├── payload.ts             # normalizeKimiPayload + file upload/compression transforms
│   ├── stream.ts               # factory-owned createKimiStreamSimple(state) + response filter
│   ├── image-ingest.ts        # early input/context image sanitization (D7)
│   ├── image-policy.ts        # supported-format gate
│   ├── image-compress.ts      # compression ladder
│   ├── kimi-cli-credentials.ts # read-only upstream kimi-code CLI credential parsing (unused today)
│   ├── prompt-addenda.ts      # WS-L K3 prompt addendum catalog
│   ├── prompt-ab.ts           # offline A/B runner harness for addenda
│   ├── project-trust.ts       # synchronous ctx.isProjectTrusted() gate for sensitive config
│   ├── settings-ui.ts         # /kimi-settings rendering helpers
│   ├── tool-schema.ts         # $ref/$defs dedup post-pass (15 KB Moonshot limit)
│   ├── tool-call-id.ts        # 64-char tool-call-id cap adapter
│   ├── usage.ts               # quota/Extra Usage snapshot rendering
│   ├── fork-capabilities.ts   # WS-Q activation-gate assertion
│   ├── tools/                 # moonshot_search / moonshot_fetch
│   └── vendor/kimi-code/      # byte-verbatim upstream modules (WS-K); see vendor-drift.test.ts
├── docs/
│   ├── architecture.md        # this document
│   ├── ENV.md                 # environment variable reference
│   ├── identity-truth-table.md # D5 human-readable mirror of src/identity-modes.ts
│   ├── programmatic-usage.md  # KimiCode() / KimiTools() API
│   ├── caching.md             # measured cache behavior
│   └── TESTING.md             # local + live E2E test runbook
└── scripts/
    ├── generate-privacy-table.ts # README privacy-table generator (I12)
    ├── sync-upstream.mjs      # vendor/manifest.json sync + drift check
    ├── test_e2e.sh            # end-to-end test runner
    └── e2e/*.sh                # focused live-suite scripts
```

Pi loads `index.ts` directly (no build step); the virtual modules `@earendil-works/pi-ai` and
`@earendil-works/pi-coding-agent` are supplied by the Pi runtime.

## Provider Registration

Native (default):

```
Provider ID:  kimi-coding  (registerNativeKimiOverlay, src/companion.ts:37-42)
api:          anthropic-messages   (NATIVE_KIMI_API, src/constants.ts)
models:       (none — Pi's own native models pass through untouched)
oauth/apiKey: (none — native auth reused untouched, §4.2 "E1")
streamSimple: createKimiStreamSimple(state)
```

`kimi-override` (explicit opt-in):

```
Provider ID:  kimi-coding  (registerKimiOverrideProvider, src/provider-override.ts:21-38)
api:          openai-completions  (OVERRIDE_KIMI_API, src/constants.ts)
baseUrl:      https://api.kimi.com/coding/v1  (getDefaultBaseUrl)
models:       buildOverrideModels(nativeSnapshot, extras, reasoningMap)  (src/models.ts)
refreshModels: createKimiRefreshModels(state)  (WS-C, src/catalog.ts)
streamSimple: createKimiStreamSimple(state)
```

Both call `pi.registerProvider("kimi-coding", ...)` on every mode transition — a config reload
that changes `provider.mode` unregisters and re-registers from scratch (I3) so a stale overlay
from the previous mode never lingers.

### Headers

Which identity headers go out is **mode-gated**, not fixed. `provider.identityHeaders`
(`native` default | `minimal` | `kimi-code-compatible`) selects a row in the D5 identity truth
table (`src/identity-modes.ts`); `resolveKimiIdentityHeaders(mode, requestClass)`
(`src/device.ts`) resolves the actual header set for a given mode and request class (`chat`,
`catalog`, `uploads`, `usage`, `search`, `fetch`). Only `kimi-code-compatible` sends the full
upstream `User-Agent` + six `X-Msh-*` headers and touches the device-id file; `native`/`minimal`
never do. See [docs/identity-truth-table.md](identity-truth-table.md) for the full per-header,
per-class breakdown and the README's generated [privacy
table](../README.md#privacy--identity-headers) for the summary.

`KIMI_CODE_CUSTOM_HEADERS` (`Name: Value` per line) applies in every mode at the lowest
precedence, reserved-filtered (`isReservedProviderHeader`) — it can never override auth,
content-negotiation, or any `X-Msh-*` header.

### Request-model propagation (B3)

`registerKimiProviderHooks` (`src/companion.ts:71-95`) registers `before_provider_request` and
`before_provider_headers` handlers scoped on **`event.model.provider === "kimi-coding"`** — the
*request's* model, never `ctx.model` (the owning session's selected model). This matters for two
cross-provider bare-Agent directions the fork's WS-P composed default makes possible:

1. A session whose selected model is a *different* provider streams a Kimi model through a
   subagent or tool call — the hooks must still fire for that one request even though
   `ctx.model.provider !== "kimi-coding"`.
2. A Kimi session streams a *different* provider's model through the same path — the hooks must
   stay inert, not apply Kimi-specific mutations to a non-Kimi payload.

Scoping on the request event, not the session context, is what makes both directions correct
(WS-Q item 2). The early image-ingestion hooks (`registerKimiImageIngestion`,
`src/companion.ts:115-140`) are the deliberate exception: `input`/`context` events carry no
request model, so they scope on `ctx.model.provider` instead — session-scoped is the only option
there, and it is not a B3 violation because those events never fire on a per-request basis.

### Fail-closed overlay ownership (B4)

`normalizeKimiPayload` (`src/payload.ts`) is the single, pure, idempotent transform for every
Kimi wire mutation except file upload — role mapping, tool-call-id capping, tool schema
normalization, `prompt_cache_key` pass-through, thinking/effort mapping, and generation overrides.
Running it twice on an already-normalized payload is a no-op (every step is delete/rename/map/
merge, stable under repetition).

The overlay's stream closure (`buildPatchedOptions` in `src/stream.ts`) is the fail-closed
**owner** of this transform — it applies unconditionally on every request path, including
compaction, branch-summary generation, and a direct caller with no hooks registered at all:

1. `applyKimiPayloadMutations` (upload + `normalizeKimiPayload`) runs on the payload the SDK
   produced, before any hook sees it.
2. The caller's original `onPayload` runs next — in a live session, this is the fork's
   `before_provider_request` dispatch, so `registerKimiProviderHooks`'s handler (above) sees an
   already-normalized payload and returns a fresh normalized copy (WS-E "return a new payload,
   never mutate").
3. `normalizeKimiPayload` runs **again**, fail-closed, using the overlay's own context (which
   knows the request's `reasoning` and cache key). This second pass means a downstream hook that
   re-normalized with a reasoning-less context — clobbering an "only"-thinking model's effort — or
   a third-party extension's hook, cannot leave the wire un-normalized. Upload is idempotent here
   too: `ms://` blocks are already rewritten, so re-running upload logic is a no-op by
   construction (it only ever touches raw base64).

So `registerKimiProviderHooks`'s `before_provider_request` handler is early-application and
observability for other extensions' hooks — the overlay's second pass is what actually guarantees
the wire is normalized, with or without any hook running at all.

## Device Identity

The device id lives at:

```text
$KIMI_CODE_HOME/device_id     (KIMI_CODE_HOME unset → ~/.kimi-code/device_id)
```

(`DEVICE_ID_PATH`, `src/constants.ts`; resolved via `getKimiCodeHome()`). It is created lazily —
only the first time `kimi-code-compatible` identity mode resolves a header that needs it
(`getStableDeviceId`, `src/device.ts`) — and only in that mode; `native`/`minimal` never read or
create it. The parent directory is created with `mkdirSync(..., {recursive:true})` (no explicit
mode); the file itself is `chmodSync`'d to `0o600` after every write, best-effort (chmod failures
on filesystems that don't support it are silently ignored — never fatal).

## Models

Native mode publishes no model list of its own — every model id, context window, cost, and
reasoning capability a user sees comes from Pi's own `kimi-coding` provider untouched. In
`kimi-override` mode, `buildOverrideModels` (`src/models.ts`) clones that same native snapshot
onto the override transport, overlaying only fields the live catalog positively advertises
(display name, context length, thinking/effort support) — native always wins for anything the
catalog is silent about (compat flags, cost, output limits; §6). `createKimiRefreshModels`
(`src/catalog.ts`, WS-C) — registered only in `kimi-override` mode
(`src/provider-override.ts:36`); native mode never runs this path and always reports catalog
source `"native"` (`describeCatalogSource`) — implements the fork's `RefreshModelsContext`
contract: it reads
`GET {base}/v1/models`, persists **native-shaped** models only into Pi's shared model store
(`isCompatibleStoredModel` rejects any `openai-completions`-api or override-`baseUrl` entry), and
returns the override-shaped list for the in-memory catalog. This is the mechanism behind the
rollback-safety guarantee: the shared store never carries override-transport data, so a
downgraded 0.6.x reads clean native-shaped models regardless of which mode 0.7.0 was running in.

## Auth

Every credential read goes through Pi's own `ModelRegistry.getProviderAuth` (`src/auth.ts`),
purpose-scoped:

| Purpose             | Used by                    | Requirement                                                        |
| -------------------- | --------------------------- | -------------------------------------------------------------------- |
| `chat-upload`       | file uploads                | bearer or API key                                                  |
| `usage`             | quota/Extra Usage snapshot | whatever the endpoint supports (bearer or API key)                 |
| `subscription-tool` | Moonshot search/fetch tools | bearer required — a stored API-key-only credential throws an actionable "sign in" error, since the server rejects a plain key for these endpoints |

`resolveKimiAuth` reads only the **nested** `AuthResult` shape
(`auth.headers?.Authorization`, `auth.apiKey`) — never a flat `.access`/`.apiKey` field (§4.3).
This package never reads or writes `auth.json`, never locks a credential file, and never
coordinates refresh concurrency itself: Pi's `CredentialStore` owns the read-refresh-write
transaction and its cross-process lock.

On a 401, `forceRefreshKimiAuth` calls `getProviderAuth(provider, {forceOAuthRefresh: true,
rejectedAccessToken})` — refreshing **exactly once** under Pi's lock; concurrent 401s collapse
into one refresh (whichever caller's `rejectedAccessToken` still matches the stored token
refreshes, the rest short-circuit onto the already-rotated credential). `classifyKimiResponseError`
(`src/auth.ts`) classifies HTTP responses: 401 is `auth-refresh` (retry once); 402/403 are
`auth-no-refresh` (auth-class, but never refreshed — a plain key rejection or subscription gate,
not an expired token); a 429 is `quota-exhausted` (never retried) only when the vendored
`classifyKimiQuotaError` recognizes the Moonshot quota shape, otherwise `retryable`.

Upstream `kimi-code` CLI credential reuse (`src/kimi-cli-credentials.ts`) is implemented but
**not currently wired into this flow** — it is strictly read-only, holds no lock, and exists only
so a future fork-side "import an existing `kimi-code` login" command can read what the CLI already
stored.

### Purity boundary

| Layer                                       | Contract                                                                 | Examples                                                                                 |
| -------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Pure                                        | No side effects, deterministic                                          | `normalizeKimiPayload`, `computeDeviceModel`, `parseDataUrl`, `isCompatibleStoredModel`     |
| Pure given injected dependencies            | Mutates input, calls an injected async fn (never `fetch`/`fs` directly) | `transformOpenAIPayloadFiles(payload, upload)`, `applyKimiPayloadMutations(payload, ctx)`  |
| Pure stream transformation                  | Async generator, no closure dependencies                                | `filterEmptyResponseStream(upstream)`                                                     |
| I/O edges                                   | `process.env`, `fs`, `fetch`, `execSync`                                | `getBaseUrl`, `uploadKimiFile`, `createKimiRefreshModels`, `resolveKimiAuth`, device-id I/O |

The rule is unchanged from earlier revisions of this document: pure and pure-given-dependencies
layers never touch `process.env`/`fs`/`fetch` directly. Environment values are read once at an I/O
edge and threaded down as plain data (`KimiPayloadContext`, `KimiRuntimeState`), so the middle
layers stay unit-testable without mocking modules. Integration-only paths (the raw `fetch` calls
inside `createKimiRefreshModels`, `uploadKimiFile`, `resolveKimiAuth`) are covered by mocked-fetch
unit tests (`tests/catalog-refresh.test.ts`) rather than a live E2E script — see
[TESTING.md](TESTING.md) for what still requires `KIMI_API_KEY` and a live server.

## Design Decisions

### D2/D3 — native default, kimi-override as explicit official-client-parity transport

Earlier revisions of this extension picked a wire protocol via an env var
(`KIMI_CODE_PROTOCOL`) at module load and registered its own model list unconditionally. That
duplicated Pi's own model ownership and made the extension's protocol choice invisible to Pi's
composer. The current design inverts this: **native is the default and the parity baseline**
(D2) — Pi's own provider stays authoritative for everything unless a user explicitly asks for
`kimi-override` (D3), which exists specifically for people who need the official `kimi-code`
CLI's exact wire shape (mid-conversation deferred tool declarations, the `reasoning_content`/
`reasoning` dialect echo) rather than Pi's own anthropic-messages semantics. Never inferred from
any other setting — an explicit `provider.mode` write is required either way.

### Why keep a custom `streamSimple` wrapper?

Three reasons, unchanged in spirit from the original design:

1. **File upload** — Kimi's `/v1/files` endpoint needs inline base64 blocks above the upload
   threshold replaced with `ms://` references before the SDK sends them, plus a compression
   ladder for oversized images and a format gate for unsupported ones (D7).
2. **Wire normalization** — `normalizeKimiPayload` owns every Kimi-specific mutation (role
   mapping, tool-call-id capping, tool schema dedup, thinking/effort mapping) as the fail-closed
   final step before the request goes out, regardless of which hooks ran.
3. **Empty-response suppression** — Kimi sometimes wraps thinking-only output in a text block like
   `(Empty response: ...)`. The wrapper drops those blocks so they never leak into the session or
   the TUI.

### Why no build step?

Pi loads extensions via jiti (TypeScript-in-JS runtime), so a zero-build setup reduces friction
for both development and distribution.

### Why a standalone package instead of a core patch?

Keeping provider integrations as extensions avoids coupling third-party middleware to the core
`packages/ai` library. Extensions version, install, and uninstall independently via `pi install` /
`pi uninstall` — and the native-mode overlay is designed so uninstalling it returns a session to
Pi's own unmodified native behavior.

## Usage

```bash
# Load temporarily
pi -e ~/workshop/pi-provider-kimi-code

# Install persistently
pi install ~/workshop/pi-provider-kimi-code

# After npm publish
pi install npm:pi-provider-kimi-code

# Inside Pi:
#   /model kimi-coding/kimi-for-coding
#   /login kimi-coding

# Or use a static API key:
KIMI_API_KEY=sk-... pi -e ~/workshop/pi-provider-kimi-code
```
