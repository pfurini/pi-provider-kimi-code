# Plan: Kimi Code Companion Integration

Status: implementation started — PR 0 and PR 0.5 done (Pi fork), PR 1 done (package), all
2026-08-05; Q1 and Q2 resolved; open: D5 identity truth table (reopened by review; the PR 1
live identity probe is committed but not yet run)

Last revised: 2026-08-05 (**PR 0.5 done and merged into `personal` at `3a5a7cba6`** — WS-Q
implemented on fork branch `pr-0.5-ws-q` with the PR-0.5 review fixes, see the WS-Q as-built
notes. Earlier the same day: external plan
review incorporated — blocking findings B1-B6 and
important findings I1-I13 folded in: WS-Q fork-prerequisite workstream added, release resequenced
behind a gated final PR, WS-E made fail-closed, D5 reopened; **owner decision same day: Pi
support is fork-only** — B1/B2 resolved by dropping published-Pi compatibility instead of
adapting to it. Earlier
same day: kimi-code re-pinned to 0.33.0; package fast-forwarded to Pi-0.83 deps; **PR 0 done on the Pi fork** — fork synced to upstream main, WS-P implemented, all Pi anchors re-verified at fork HEAD `442cedcac`, harness green). History:
drafted 2026-07-24; source-verified 2026-07-26; rebased onto package 0.6.9 on 2026-07-28;
restructured for implementation 2026-07-29.

## 1. Mission and operating context

Turn this package from a _replacement_ of Pi's `kimi-coding` provider into a _companion_ to it,
with feature parity against kimi-code's provider surface, while fixing the reliability gaps that
provider replacement created.

Operating context an implementer must know:

- **These are personal forks.** The owner runs a Pi fork (`/Users/paolof/Developer/ai/pi`, branch
  `personal`) and this package fork (`pfurini/pi-provider-kimi-code`). Both track their upstreams
  (`earendil-works/pi`, `Leechael/pi-provider-kimi-code`) but **nothing is contributed back**.
  Where this plan says "change Pi", it means the fork — no upstream approval loop exists.
- **K3 is the primary model.** All reliability requirements are stated against K3 first. Other
  Kimi models must not regress, but K3 is the bar.
- **Hard requirement:** every use case inside Pi must work reliably with K3 — interactive chat,
  subagents, background agents, bare `Agent`/`agentLoop()` callers, session resume, compaction.
  No path may crash on an unknown API ID or silently lose Kimi middleware. Decision D8 exists to
  make this structural rather than patched.
- **Scope bound.** Parity target is kimi-code's _provider surface_: wire protocol, request
  normalization, auth, model catalog, identity headers, Moonshot services, usage, Files API.
  The agent loop, sessions, TUI, plugin marketplace, telemetry, and the web/VSCode hosts are Pi's
  or out of scope.
- **Dependency rule.** The package must never depend on an LLM SDK (`openai`,
  `@anthropic-ai/sdk`, `@google/genai`, `zod`). Image codecs (`jimp` + WebP-decoder wasm) are the
  only sanctioned runtime dependencies (D7).

## 2. Baselines

| Repo         | Pinned at                                                                                                                                                                                                       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This package | **0.6.9** at `816e3de` (= upstream `Leechael/main`, fast-forwarded 2026-08-05: dev deps → `^0.83.0` + one comment)                                                                                              | Verified green against Pi **0.83.0**: 274 tests, `tsc --noEmit` clean, `oxlint` clean                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Pi           | **fork `personal` at `442cedcac`** = upstream `main` merged 2026-08-05 (contains v0.83.0; npm `latest` is 0.83.0) + local work + **PR 0 implemented**. All Pi citations re-anchored and re-verified at this SHA | Native Kimi OAuth first shipped in 0.82.0 (`a5afc3f1`, #6935) → peer floor. Native Kimi model data byte-identical from 0.82.1 through the 0.83.0 tarball and the fork build. The Appendix composer harness was **re-run green at this SHA** (parity, auth inheritance, overlay dispatch, silent mismatch all confirmed). Note the fork now carries unreleased upstream work (post-0.83 JSONL-session refactor etc.); the package CI targets **the fork build at this SHA only** (fork-only support, D1); published 0.82.0/0.83.0 are no longer tested. ⚠ The fork self-reports version 0.83.0 while diverging from the published 0.83.0 API (`RefreshModelsContext`, §4.2) — semver cannot distinguish them, so the fork requirement is enforced by the WS-Q capability probe at activation, never by a version check |
| kimi-code    | **`53c832dfd`** / **0.33.0** (working tree fast-forwarded 2026-08-05, 106 commits)                                                                                                                              | Every kimi-code citation below was re-anchored and re-verified at this SHA. Of the five vendoring targets only `identity.ts` changed (interface rename — see §4.4 Identity). **The CLI now defaults to the agent-core-v2 engine** (`f881cdd97`; legacy v1 behind `KIMI_CODE_LEGACY_FLAG`) — see the v1/v2 note in WS-K                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Citation legend — all three repos use `packages/` paths:

| Path prefix                                                                                                       | Repository   |
| ----------------------------------------------------------------------------------------------------------------- | ------------ |
| `packages/ai/…`, `packages/coding-agent/…`, `packages/agent/…`                                                    | Pi           |
| `packages/kosong/…`, `packages/oauth/…`, `packages/node-sdk/…`, `packages/agent-core-v2/…`, `apps/…`, `plugins/…` | kimi-code    |
| `src/…`, `index.ts`, `tests/…`, `docs/…`                                                                          | this package |

Collision warning: `packages/ai/src/api/anthropic-messages.ts` is **Pi's** Anthropic
implementation; `packages/agent-core-v2/src/kosong/provider/bases/anthropic/anthropic.ts` is
**kimi-code's**.

The 0.6.9 rebase resolved several problems this plan originally listed (README misstatement,
`KIMI_MODEL_NAME`, identity pin, dev-dep floor, the flat 32000 output cap) and shipped useful fixes
to preserve through the refactor: adaptive thinking on the Anthropic wire (`7c3f5df`), production
401 text matching (`03f3cdd`), stale-token 401 recovery for discovery and uploads
(`6492055`/`2a4463d`), temperature/top_p omitted unless configured (`6c374bb`), cross-request
`ms://` upload cache (`5a5102d`/`4398540`), provider registration before discovery completes
(`b708c2b`/`90b145a`), and sw_vers-free macOS version reads (`e099ff3`). Two 0.6.9 changes are
superseded by decisions below: the window-tracking output cap (D2 inherits native values instead)
and the global API fallback (D8 removes its cause).

## 3. Remaining problems this plan fixes

1. `index.ts` still registers replacement `models` + `oauth` on the native `kimi-coding` id
   (`index.ts:523-531`). The companion pivot has not started.
2. Custom API IDs (`kimi-openai-completions`, `kimi-anthropic-messages`) are invisible to Pi's
   process-wide registry; bare `Agent` dispatch throws `No API provider registered`
   (`packages/ai/src/compat.ts:245`). `Api` is `KnownApi | (string & {})`
   (`packages/ai/src/types.ts:28`), so this is a runtime-only failure. 0.6.9 masks it with a
   global fallback (`index.ts:430-516`); D8 removes the cause.
3. Replacement models don't preserve native `compat` metadata (`allowEmptySignature`,
   `forceAdaptiveThinking`) or respect native `thinkingLevelMap` presence/absence, and 0.6.9's
   window-tracking cap still synthesizes output limits instead of inheriting native ones
   (K3 native: 131072 output, not its 1048576 window).
4. `deferredToolsMode: "kimi"` is not enabled for the package's OpenAI-shaped models.
5. `src/oauth.ts`, `src/usage.ts`, `src/tools/common.ts` assume the file-backed `auth.json`
   store; custom/in-memory credential stores are bypassed, and OAuth refresh/locking duplicates
   what Pi now owns.
6. Authenticated catalog discovery runs during factory startup, before canonical provider auth
   exists.
7. `resolvedStore` (`src/stream.ts`) and `runtimeOverride` (`src/config.ts`) are process-global;
   multiple `KimiCode()` instances interfere.
8. Full device identity headers (hostname, OS, device model, stable device ID) are sent with no
   user-facing mode selection. Package UA is `kimi-code-cli/0.29.1` (upstream CLI is at 0.33.0 — the hand-edited pin drifts every release); native Pi sends
   `KimiCLI/1.5` — different client identities.
9. Missing kimi-code request normalizations (§4.4) and image safety (§4.5): no 64-char tool-call
   ID cap, no reasoning-key dialect, no format gate, no compression.
10. `docs/architecture.md` documents a wrong device-ID path; actual is `KIMI_CODE_HOME` else
    `~/.kimi-code/device_id`.

## 4. Verified reference

Facts below were read from source (or, where marked, from live docs) and are load-bearing.
Implementers should trust these citations rather than re-deriving them. Any test asserting native
model values must snapshot them from the live registry at runtime — `packages/ai/src/providers/data/`
is a gitignored build artifact (verified byte-identical to the published 0.82.1 tarball, but still
an artifact).

### 4.1 Native Kimi models (Pi 0.82.1; verified byte-identical in the 0.83.0 tarball)

| ID                          | Context | Max output | Cost in/out/cacheRead | `compat`                                       | `thinkingLevelMap` |
| --------------------------- | ------- | ---------- | --------------------- | ---------------------------------------------- | ------------------ |
| `k3`                        | 1048576 | 131072     | 3 / 15 / 0.3          | `allowEmptySignature`, `forceAdaptiveThinking` | present            |
| `k3-256k`                   | 262144  | 131072     | 0 / 0 / 0             | `forceAdaptiveThinking`                        | present            |
| `kimi-for-coding`           | 262144  | 32768      | 0.95 / 4 / 0.19       | `allowEmptySignature`, `forceAdaptiveThinking` | **absent**         |
| `kimi-for-coding-highspeed` | 262144  | 32768      | 1.9 / 8 / 0.38        | `forceAdaptiveThinking`                        | **absent**         |

Present maps are identical: `low→"low"`, `high→"high"`, `max→"max"`, others `null`. All four are
`anthropic-messages` on `https://api.kimi.com/coding` with `User-Agent: KimiCLI/1.5`. The provider
registers API-key auth (`KIMI_API_KEY`) plus OAuth "Kimi Code (subscription)"
(`packages/ai/src/providers/kimi-coding.ts:7-22`) and declares **no `refreshModels`**.

### 4.2 Pi provider-composer contract (verified by execution, harness in Appendix)

- Extension config without `models` passes native models through untouched; `baseUrl` is the only
  optional rewrite (`provider-composer.ts:212-214`). Confirmed: field-for-field parity after
  overlay registration.
- Native auth is inherited when the extension omits `oauth`/`apiKey`
  (`provider-composer.ts:306`). Registering either replaces it. Confirmed.
- Overlay dispatch is gated on `model.api === extension.api` (`provider-composer.ts:458`).
  A mismatch makes the overlay **silently inert** — confirmed: no warning, no error, request
  falls through to native.
- `stream()` and `streamSimple()` both route to the overlay; `streamWith` ignores its `simple`
  flag in the extension branch and downcasts `options` (`provider-composer.ts:451-461`).
  Confirmed via `provider.stream()`.
- A throwing overlay records a composition error and reinstates the builtin provider
  (`model-runtime.ts:258-262`); with no overlay at all the builtin is used untouched
  (`model-runtime.ts:249-254`).
- `oauth.modifyModels` is a documented-legacy projection reachable only through
  extension-registered OAuth (`provider-composer.ts:436-438`); D4 retires our use of it.
- `refreshModels` — ⚠ **the fork and published Pi expose incompatible contracts** (review B1;
  re-verified at fork HEAD 2026-08-05). Resolved by D1 fork-only support: WS-C targets the fork
  contract exclusively. The table stays as the record of why a version check can never work —
  the fork self-reports 0.83.0:

  | Surface                 | Published 0.82.0                                            | Published 0.83.0                   | Fork `442cedcac`                                                                              |
  | ----------------------- | ----------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------- |
  | Context fields          | `credential?`, `store`, `allowNetwork`, `force?`, `signal?` | same as 0.82.0                     | `credential?`, `stored?` (readonly snapshot), `publish()`, `allowNetwork`, `force?`, `signal` |
  | Result contract         | returned list _replaces_ the models                         | same                               | returns `void`; models land via generation-checked `context.publish()`                        |
  | `ModelsStoreEntry.etag` | **absent**                                                  | present, echoed as `If-None-Match` | present                                                                                       |

  (Fork: `packages/ai/src/models.ts:46-58`, `:127`; published shapes from the 0.82.0/0.83.0
  tarballs; composition at `provider-composer.ts:480-494`.) Catalog code typechecks and tests
  against the fork build at the pinned SHA only (WS-J). The fork additionally accepts an
  API-indexed stream map on provider parts (`models.ts:750-753`) — noted as the future path for
  the I2 mixed-protocol case.

### 4.3 Pi auth and extension hooks used by this plan

- `await ctx.modelRegistry.getProviderAuth("kimi-coding")` → `AuthResult | undefined`
  (`model-registry.ts:115`). `AuthResult = {auth: ModelAuth, env?, source?}`
  (`packages/ai/src/auth/types.ts:104-110`); `ModelAuth = {apiKey?, headers?, baseUrl?}` (`:7-11`).
  Bearer = `result.auth.headers?.Authorization`; key = `result.auth.apiKey`. Never the flat shape.
- ⚠ `getProviderAuth(provider)` accepts **no options** — no `signal`, no force-refresh (fork
  `model-registry.ts:115-117`; re-verified 2026-08-05). OAuth re-resolution refreshes only near
  expiry, so a server-invalidated but unexpired token re-resolves to the same token; the forced
  401 refresh promised by WS-D is impossible without the WS-Q item 3 fork extension (review B5).
- ⚠ `before_provider_request` / `before_provider_headers` / `after_provider_response` carry **no
  model** (`extensions/types.ts:682-702`; Pi receives the request model in `sdk.ts` and discards
  it). `ctx.model` is the _owning session's_ selected model, not the request's — scoping Kimi
  middleware on it misfires for cross-provider bare Agents (review B3); WS-Q item 2 adds
  `event.model`. Hook exceptions in `before_provider_request` are recorded and ignored
  (fail-open), so mandatory normalizations must live in the fail-closed overlay (WS-E, review B4).
- Tool `execute(toolCallId, params, signal, onUpdate, ctx)` (`extensions/types.ts:486-492`).
- `ctx.isProjectTrusted()` is synchronous (`extensions/types.ts:338`); the package's awaited shim
  is pre-0.82 compatibility and collapses.
- `input` event → `{action:"transform", text, images}` (`extensions/types.ts:850-853`).
- `context` event → `{messages}`; runner assigns the result over the working list
  (`extensions/types.ts:677-681`, `runner.ts:1017-1031`; `structuredClone` at `:1020` means stored
  session history is not rewritten — per-call sanitation only).
- `transformContext` runs inside `streamAssistantResponse` immediately before `convertToLlm`
  (`packages/agent/src/agent-loop.ts:288-295`) — every main-loop LLM call, no path around it.
- Compaction/summarization bypass the agent loop: they call `agent.streamFunction` directly
  (`agent-session.ts:2000-2010`), which is the sdk `streamFn` → `modelRuntime.streamSimple`
  (`sdk.ts:360-370`) — i.e. the composed provider, so a provider overlay still catches them.
- `before_agent_start` result may return `systemPrompt` ("replace for this turn … chained",
  `extensions/types.ts:1103-1107`); the runner threads it through handlers
  (`runner.ts:1145-1161`); the session applies it and **resets to base when absent**
  (`agent-session.ts:1395-1402`); `ctx.model` is a live lazy getter at fire time
  (`runner.ts:725-728`, descriptor-preserving clone at `:1124-1127`).
- Root cause of the bare-`Agent` gap — **fixed on the fork by WS-P**: upstream Pi installs
  pi-ai's **raw compat** `streamSimple` as the process default (`setDefaultStreamFn`,
  `packages/agent/src/stream-fn.ts:11-20`, consumed in `agent.ts`), which resolves only from the
  global API registry and bypasses the composed provider. The fork replaces it with
  `composedDefaultStreamFn` (`sdk.ts:47`; see WS-P as-built). Pi's own precedent for message sanitation:
  `convertToLlmWithBlockImages` replaces images with a text placeholder, self-described as
  defense-in-depth (`sdk.ts:271-300`; role check incl. `toolResult` at `:279`).
- Do **not** override builtin API-registry slots: `getBuiltinProviderForModel` compares registry
  entries against builtin _instances_ (`compat.ts:236`); replacing `anthropic-messages` would
  knock every Anthropic model in the process off the builtin path (`compat.ts:255-263`).

### 4.4 kimi-code wire contract (pinned `53c832dfd` / 0.33.0)

Reuse reality: all 15 `@moonshot-ai/*` workspace packages are `private: true` and unpublished;
the only npm artifact is the bundled CLI (`bin` only, no exports). The packages are however
written for source consumption (`kosong` exposes `./providers/*` as raw TS). Hence vendoring with
drift detection (Workstream K). Moonshot itself vendors Pi's TUI (`@moonshot-ai/pi-tui` 0.80.8).

**Engine duality (0.33.0).** The CLI default switched to the agent-core-v2 engine
(`f881cdd97`); the v1 engine (`packages/kosong` + `packages/agent-core`) remains behind
`KIMI_CODE_LEGACY_FLAG`. v2 carries its own copies of the Kimi provider layer under
`packages/agent-core-v2/src/kosong/provider/`: `providers/kimi/kimi.contrib.ts` (the live Kimi
trait), `providers/kimi/kimi-schema.ts`, `providers/kimi/kimi-files.ts`,
`providers/kimi/kimi-errors.ts`, `bases/tool-call-id.ts`, `bases/openai/reasoning-key.ts`.
Verified: the v1↔v2 twins differ only in doc headers, import paths, and v2 error classes — the
logic is byte-equivalent where it matters, and `normalizeKimiToolSchema` exists identically in v2
(`providers/kimi/kimi-schema.ts:110`). The 64-char tool-call-ID policy moved to the v2 OpenAI
base as the default (`bases/openai/openai-legacy.ts:87-88`); v2's Kimi trait explicitly documents
it as "deliberately absent … the base default is identical" (`kimi.contrib.ts:76`) — the contract
is unchanged, only its home moved. Two genuinely new v2 behaviors: quota-exhausted 429s are
classified via `classifyKimiQuotaError` into `APIProviderQuotaExhaustedError` with documented
Moonshot wire shape `error.type: "exceeded_current_quota_error"` (wording varies by account
state; nested shapes included) and excluded from retry
(`packages/kosong/src/errors.ts`, `providers/kimi/kimi-errors.ts`) — ⚠ OpenAI-style
`insufficient_quota` is **not** handled by the Kimi classifier; the v2 OpenAI base
(`bases/openai/openai-common.ts`) classifies it separately (review I6) — port both to their
respective owners; and the Kimi-Anthropic trait
now encodes thinking as `thinking: {type: 'enabled'}` plus top-level `output_config: {effort}`,
stripping the interleaved-thinking beta (`kimi.contrib.ts:57-58`, `:294-300`).

Protocol:

- Enum is `'kimi' | 'anthropic'` (`managed-kimi-code.ts:16`); `kimi` = OpenAI Chat Completions +
  Moonshot extensions via the `openai` SDK (`kimi.ts:408`). There is no `openai` protocol name.
- Protocol is **per-model, server-advertised** via `/models`; absent ⇒ `kimi`
  (`managed-kimi-code.ts:18-20`). Native Pi hardcodes all four models as `anthropic-messages`.
  **Q1 live check (2026-07-29, subscription OAuth, fixture
  `tests/fixtures/kimi-coding-v1-models.2026-07-29.json`): the `protocol` field is absent on all
  four models** ⇒ the official client routes every model, K3 included, through the `kimi`
  transport. The catalog also reports: `supports_thinking_type: "only"` on all four
  (thinking cannot be disabled — matches native Pi's `off: null` maps); `think_efforts`
  `low/high/max` with **`default_effort: "high"`** on `k3`/`k3-256k` and no `think_efforts` on
  the K2.7 pair (matches native map presence/absence exactly); `supports_image_in: true`
  everywhere; **`supports_video_in: true` on `k3` and both K2.7 models, `false` on `k3-256k`**;
  `supports_tool_use` absent everywhere (⇒ default true); catalog IDs exactly the four native
  ones, no account-specific extras; display names differ cosmetically ("K3", "K2.7 Coding").
- Anthropic-protocol models get `betaApi: true` (`managed-kimi-code.ts:558`) and dispatch via
  `client.beta.messages.create` with `betas` in the body (`anthropic.ts:1022-1039`, `:1004`);
  Pi instead sends the `anthropic-beta` header on the standard path
  (`packages/ai/src/api/anthropic-messages.ts:879`, `:921`).
- Cache key: `prompt_cache_key` in generation kwargs on the `kimi` protocol (`kimi.ts:73`);
  `metadata.user_id` on the Anthropic transport (`anthropic.ts:894-897`). Neither is
  auto-injected upstream — so this package stops injecting `prompt_cache_key` by default.

Request normalizations to port (each needs a contract test; gaps are correctness bugs, not
polish). Rows cite v1 `kimi.ts` for readability; the **authoritative live implementation is v2's
`kimi.contrib.ts`**, whose header enumerates the same behaviors (`kimi.contrib.ts:12-58`), and
contract tests must assert against v2-derived oracle captures:

| Behavior                                                                                             | Upstream                      | In package 0.6.9?                                     |
| ---------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------- |
| `max_tokens` → `max_completion_tokens`, `max_tokens` deleted from wire; `max_completion_tokens` wins | `kimi.ts:530-537`             | Partial (env only)                                    |
| Tool-call IDs sanitized, capped at **64 chars**                                                      | `kimi.ts:88-91`               | **No**                                                |
| Reasoning-key dialect: observe `reasoning_content` vs `reasoning` inbound, echo same key outbound    | `kimi.ts:327`, `:505-507`     | **No** — getting this wrong drops thinking continuity |
| `$`-prefixed builtins → `{type:'builtin_function', function:{name}}`, no params                      | `kimi.ts:197-204`             | **No**                                                |
| `messages[].tools` mid-conversation declarations (= Pi `deferredToolsMode:"kimi"` contract)          | `kimi.ts:185-193`             | **No**                                                |
| Assistant msg with tool calls + effectively-empty content omits `content`                            | `kimi.ts:141-154`             | Verify                                                |
| `stream_options: {include_usage:true}` when streaming                                                | `kimi.ts:556-558`             | Verify                                                |
| Usage may arrive at `choices[0].usage`                                                               | `kimi.ts:244-257`             | Verify                                                |
| Top-level `thinking` `{type, effort?, keep?}`                                                        | `kimi.ts:539-547`, `:587-607` | Yes                                                   |
| Capture `x-trace-id` response header                                                                 | `kimi.ts:579`                 | **No**                                                |
| Tool schemas via `normalizeKimiToolSchema`                                                           | `kimi.ts:210`                 | Equivalent local impl (replace, WS-K)                 |

Catalog (`GET {base}/models`, bearer; `{data:[...]}`, `managed-kimi-code.ts:487-522`; parse at
`:415-445`): `id` (required), `context_length` (required positive int, throws otherwise),
`display_name`, `supports_reasoning`, `supports_image_in`, `supports_video_in`,
`supports_tool_use` (**defaults true when absent** — package doesn't parse it),
`supports_thinking_type` (`'only'|'no'|'both'`), `think_efforts`
(`{support, valid_efforts, default_effort}`), `protocol`. **No cost, no max output size** — those
must always come from the native Pi baseline (`maxOutputSize` exists upstream only as a manual
alias override, `managed-kimi-code.ts:139-146`). 401/**402**/403 are auth-class responses
(`:505`); package treats 402 generically today. A quota-exhausted 429 must not be retried
(kimi-code `cdbd33c13`, post-pin).

Auth/endpoints (all match the package already): client id
`17e5f671-d194-4dfb-9706-5516cb48c098`, OAuth host `https://auth.kimi.com` with
`KIMI_CODE_OAUTH_HOST`/`KIMI_OAUTH_HOST` overrides (`packages/oauth/src/constants.ts:3-12`); base
`https://api.kimi.com/coding/v1` (`managed-usage.ts:29`); usage at `{base}/usages`
(`:45-47`). 401 handling shape: refresh once with `force: true`, retry, second 401 ⇒
login-required (`kimi-code-model-provider.ts:106-126`).

Moonshot services — wire already matches exactly; only the config model changes (Workstream G):
search `POST {base}/search` `{text_query}` → `{search_results}`
(`webSearchService.ts:103`, `moonshot-web-search.ts:56`, `:81`; distinct 401 handling `:62-67`);
fetch `POST {base}/fetch` `{url}` (`webService.ts:92`, `moonshot-fetch-url.ts:56`). Upstream
models them as `[services]` entries auto-provisioned on login, each with own
`baseUrl`/`apiKey`/`oauth` (`managed-kimi-code.ts:172-175`, `:626-631`).

`kimi_datasource` is an **official MCP plugin** (marketplace v3.3.0, `mcpServers.data` running
bundled `bin/kimi-datasource.mjs` + `SKILL.md`; `plugins/official/kimi-datasource/`). Pi runs MCP
natively ⇒ delete the bespoke tool, point at the plugin. ⚠ Not a drop-in for Pi-authenticated
users (review I7): the plugin reads `~/.kimi-code/credentials/*.json` and tells users to log in
through Kimi Code — it does **not** consume Pi's `getProviderAuth`. Docs must state the separate
Kimi Code login requirement (WS-I); a Pi-auth-aware launcher is possible fork work, out of scope
for 0.7.0.

Identity (`packages/oauth/src/identity.ts`): `createKimiDefaultHeaders` = UA + **six** `X-Msh-*`
headers (`:128-136`; the plan previously said five — corrected by review I12). **Interface changed in 0.33.0** (`40172c7ca`, host-identity unification):
`KimiHostIdentity.userAgentProduct` renamed to **`productName`**, and a **required `platform`
field** was added — `X-Msh-Platform` is no longer hardcoded to `kimi_code_cli`; every host must
declare its own token (`kimi_code_desktop` exists), validated non-empty ASCII with no fallback. A
`replaceUserAgentProduct(userAgent, product)` helper swaps the UA product token while preserving
version/suffix. UA is `<product>/<version>` with host-supplied product — `kimi-code-cli` (CLI,
`apps/kimi-code/src/cli/version.ts:52`) vs `kimi-code-vscode` (VSCode,
`apps/vscode/src/runtime/kimi-runtime.ts:63`), both via `productName`. Device id is
`randomUUID()` at `<homeDir>/device_id`, dir `0o700` file `0o600` (`:53-75`); homeDir injected by
host — `KIMI_CODE_HOME` else `~/.kimi-code` (`apps/kimi-code/src/utils/paths.ts:34-40`);
`KIMI_CODE_CUSTOM_HEADERS` is the lowest-precedence header layer (`:153-183`, applied at
`kimi-code-model-provider.ts:88-94`). Upstream version is now 0.33.0 — derive the pin during
vendor sync instead of hand-editing `src/constants.ts:49`.

### 4.5 Image handling (docs-verified + live-check items)

Two official strategies exist; the package implements one, kimi-code the other. They compose.

**Upload (package has it; documented Moonshot API).** `POST /v1/files` multipart
`file` + `purpose`; enum `file-extract | image | video | batch`; reference as
`{"type":"image_url","image_url":{"url":"ms://<file-id>"}}`. Per-file 100 MB; account quota
1,000 files / 10 GB; request body ≤ 100 MB; images ≤ 4K recommended. **http(s) image URLs are not
supported** — inline base64 or `ms://` are the only two options. Package implementation matches
(`src/payload.ts` — `purpose: isVideo ? "video" : "image"`, `ms://${id}`; videos always upload
since Kimi has no inline video path, `src/payload.ts:120-132`). Sources:
[Upload File](https://platform.kimi.ai/docs/api/files-upload),
[Vision guide](https://platform.kimi.ai/docs/guide/use-kimi-vision-model);
[kimi-cli#1087](https://github.com/MoonshotAI/kimi-cli/issues/1087) reports image uploads
succeeding on `api.kimi.com/coding/v1/files` while video regressed — treat `/files` as fallible
and pin the contract with a live test (PR 1). Keep upload **on by default**.

**Format gate + compression (kimi-code has it; package lacks it).**

- `image-format-policy.ts` (270 ln): closed accepted set `image/png|jpeg|gif|webp` (`:34-39`).
  Any other MIME is rejected by the API and, persisting in session history, makes **every
  subsequent request fail** — "session poisoning" (`:1-29`). The accept/reject decision must
  **sniff magic bytes** — declared MIME alone is insufficient; a mislabeled image would pass a
  MIME-only gate and still poison the session (review I6). Forward the canonical (sniffed) MIME,
  refuse with a text notice.
- `image-compress.ts` (1194 ln): `MAX_IMAGE_EDGE_PX` 2000 (`:58`, env `KIMI_IMAGE_MAX_EDGE_PX`
  `:65`); `IMAGE_BYTE_BUDGET` 3.75 MiB raw ⇒ ≤ 5 MB base64 (`:96-102`);
  `READ_IMAGE_BYTE_BUDGET` 256 KiB for model-initiated reads (`:103-118`); fallback edges
  2000/1000/768/512/384/256 (`:152`); decode guard 64 MiB (`:183`). Never silent: caption +
  original dimensions. GIF/animated-WebP pass through. Failure posture: decode/encode errors
  return original bytes; caller re-checks the limit and falls through to upload.
- User-facing config: `[image]` table with `max_edge_px` / `read_byte_budget`
  (kimi-code `docs/en/configuration/config-files.md:345-354`).
- Server rejection phrasing (learned from post-pin upstream `dbb69a267` + revert `1896d1a13`):
  Kimi rejects bad images with a standalone _"Unsupported image. Please try another one."_.
  kimi-code classifies image-format errors (`kosong/src/errors.ts`, `isImageFormatError`) and
  recovers by resending with media stripped; the standalone-phrase matcher was added and then
  **reverted** within two commits, so treat that recovery as unstable upstream. Our design stays
  prevention-first (the format gate); a classify-and-strip recovery is an optional later
  enhancement, not part of this plan.

## 5. Decision log

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Pi support is **fork-only** (owner decision 2026-08-05, superseding the published-range support model and review B2's tier proposal): the only supported Pi is the owner's fork carrying WS-P + WS-Q. `peerDependencies` stay `>=0.83.0 <0.84.0` as a formality (the fork self-reports 0.83.0; semver cannot express "fork") — the real gate is the WS-Q capability probe at activation: marker absent ⇒ activation fails with an actionable error naming the fork requirement. Dev deps and CI resolve Pi from the fork build at the pinned SHA, not from npm. Drop all pre-0.82 compatibility code                                                                                                                                                                                                                                                                                                                                                                                                                                        | Decided (fork-only 2026-08-05)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| D2  | Default mode = **native companion**: minimal provider-scoped overlay (`api` + `streamSimple` only); never register `models`/`oauth`/`apiKey`/`baseUrl` in native mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Decided, execution-verified                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D3  | Transport override mode named **`kimi-override`** (upstream vocabulary; no `openai` protocol exists); explicit opt-in, never inferred. Q1 outcome: the server declares no protocol for any model, so the inversion clause (an affirmative server contradiction of Pi's transport) did **not** trigger — native mode keeps Pi's Anthropic transport, which demonstrably works. `kimi-override` is upgraded from escape hatch to **official-client-parity transport**: with no `protocol` declared, kimi-code itself speaks the `kimi` transport to all four models. **Owner's operative mode (2026-07-29): `kimi-override`, selected via home config** — the code default stays `native` (parity baseline, snapshot source, uninstall story, and the control arm for transport A/B tests), but the override path is the primary daily and primary-tested path, held to wire faithfulness against kosong (WS-E oracle)                                                                                                                        | Decided (Q1 resolved 2026-07-29)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| D4  | Auth is Pi's: no package OAuth registration, no `auth.json` access, no `proper-lockfile`, no `oauth.modifyModels`; auxiliary features resolve auth via `ctx.modelRegistry.getProviderAuth`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Decided                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D5  | Identity modes `native` / `minimal` / `kimi-code-compatible`; default `native`; device ID lazy, UUID, `0o700`/`0o600`; UA product string settled by PR 1 live check. 0.33.0 strengthens the mint-our-own branch: upstream now **requires** each host to declare its own `productName` + `platform` (`kimi_code_desktop` exists beside `kimi_code_cli`), so a Pi-specific identity is the upstream-conformant pattern, not a deviation — the PR 1 probe now tests whether the _server_ accepts an unknown platform token, not whether the pattern is legitimate. **Reopened by review (I12): before WS-E header work lands, D5 must ship an exact truth table — for every identity mode × request class (chat, catalog, uploads, usage, search, fetch): UA product/version, `platform` token, each of the six `X-Msh-*` headers, device-ID behavior, and custom-header precedence.** The README privacy table (WS-I) is generated from it                                                                                                    | **Open** (truth table + UA sub-item)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D6  | Reuse = vendor kimi-code's **pure modules** with drift detection (WS-K); never vendor `kosong/kimi.ts` or anything importing an LLM SDK                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Decided                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D7  | Image pipeline = **gate → compress → upload**, upload on by default; adopt `jimp` + WebP wasm as lazily-imported pinned deps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Decided                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D8  | **Fix the root cause in the Pi fork**: composed-provider default stream function replacing raw-compat `setDefaultStreamFn(streamSimple)`. **Implemented on the fork (PR 0 done, 2026-08-05)** — see WS-P as-built. The package-side consequence is now unblocked: adopt canonical API IDs and delete the 0.6.9 global fallback + custom IDs (PR 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Implemented (fork); package side pending PR 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D9  | K3 system-prompt addenda via `before_agent_start` (append, never replace); every addendum ships **off** until A/B-proven                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Decided (mechanism)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| D10 | Delete bespoke `kimi_datasource`; point at the official MCP plugin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Decided                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Q1  | Live `/models` protocol check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | **Answered 2026-07-29.** Fixture: `tests/fixtures/kimi-coding-v1-models.2026-07-29.json`; findings in §4.4. `protocol` absent on all models ⇒ official client uses `kimi` transport; no affirmative contradiction of Pi's Anthropic transport ⇒ D3 stands, with `kimi-override` reframed as the official-parity transport. Two follow-ups feed other items: `supports_video_in` is per-model (see Q2), and the K3 failure modes under WS-L should be A/B-tested across both transports — if they are transport-specific, that changes the WS-L calculus |
| Q2  | Video input modality. **Answered 2026-07-29: option (b) — keep the cast, add a canary test.** Verified basis: every Pi consumer of `model.input` checks only `includes("image")` (`read.ts:116`, `transform-messages.ts:36`, `openai-completions.ts:1252`, `list-models.ts:71`), so an extra `"video"` entry is inert; the upload transform keys on payload `video_url` blocks (`src/payload.ts:241`), not on `model.input`; per-model values are already catalog-driven via `supportsVideoIn` (`src/models.ts:56-58`), correctly excluding `k3-256k`. The cast (`src/models.ts:139`) stays, guarded by `tests/video-modality-canary.test.ts`: feed a `"video"`-bearing model through Pi's list/read/serialize paths and assert behavior is identical to an image-only model — a future Pi that starts consuming `input` more strictly fails CI instead of failing silently. Full video support in the Pi fork (VideoContent, TUI attachment, serializer encoding) remains a separate optional post-0.7.0 project; nothing in (b) blocks it |

### D8 rationale (condensed)

(Historical — the state this decision fixed.) Pi's process default stream function _was_ pi-ai's
raw compat `streamSimple` (`sdk.ts:36` pre-WS-P; the fork now installs `composedDefaultStreamFn`
at `sdk.ts:47`), which resolved only global-registry API IDs and bypassed the composed provider. Consequences: custom API
IDs crash bare `Agent` callers (the PR #55 crash), and even with 0.6.9's fallback registered,
bare-`Agent` traffic in **native mode** gets Pi's stock serializer with zero package middleware —
the fallback only ever matches the custom IDs. Neither keeping nor deleting the fallback meets
"every use case reliable with K3". The fork fix — a late-bound default that routes through
`modelRuntime` (same `ref.current` pattern Pi already uses in `sdk.ts`) — gives background agents
the full composed pipeline (middleware, native OAuth, identity) for every provider, and makes
canonical IDs safe, which then deletes `index.ts:430-516` and the custom-ID architecture.
Interim: the 0.6.9 fallback is kept as the safety net; it never displaces occupied registry slots
(`index.ts:503`), so it is harmless during migration. Never wrap builtin registry slots instead
(§4.3 last bullet).

## 6. Target behavior

**Native companion (default, empty config).** Native `kimi-coding` models, metadata, auth, and
base URL untouched — **exact metadata parity, no divergences** (review I1: native mode registers
no `models`, so the composer passes native models through unchanged and no mechanism exists to
apply catalog data; the previously claimed thinking-map divergence was impossible as written).
No authenticated network I/O during factory execution. No Moonshot tools registered. No device
identity headers. Overlay registered as `api: "anthropic-messages"` + `streamSimple` only, with a
startup assertion that every native Kimi model's `api` matches the registered `api` (silent-inert
risk, §4.2). Uninstall restores plain native behavior.

**`kimi-override` (explicit).** Snapshot native models at `session_start` before first
replacement; clone field-for-field; switch API to canonical `openai-completions` + base
`/coding/v1`; merge `compat: {...native, deferredToolsMode: "kimi"}`; overlay only
server-advertised fields (availability, display name, context length, reasoning, image input,
efforts, wire protocol/model id); native values win for everything the catalog doesn't advertise
(output limits, prices, compat). The override is **single-transport** (one extension
registration carries one `extension.api`; review I2): every override model speaks
`openai-completions`. A catalog model advertising a conflicting `protocol` is excluded from the
override, with a startup warning — never silently bypassed. **(revised 2026-08-06: wording, not
behavior.)** The exclusion is unchanged, but the model is **unavailable in override mode**, not
"left native": one registration cannot leave a single model on the native path (registering
`models` replaces the composer's whole list and strips headers, §4.2), so true left-native is
unreachable here. The startup warning tells the user to switch `provider.mode` to `native` to use
the model. The fork's API-indexed stream map (§4.2) is the future mixed-protocol path that would
let a conflicting model stay reachable without switching modes. Account-specific
catalog IDs with no native baseline are **rejected with a startup warning** rather than
registered with guessed metadata ("conservative metadata" is not implementation-ready). Q1
observed neither case; the fork's API-indexed stream map (§4.2) is the future path if either
materializes. Reuse native auth — register no OAuth/apiKey. Fallback on any
catalog failure is the native snapshot, never a synthesized one-size config.

**Bare `Agent` / background agents (post-D8).** All models use canonical API IDs. The fork's
composed default stream function routes every uncomposed caller through `modelRuntime`, so
package middleware, OAuth, and identity apply everywhere; no global API registration remains.
Pi without WS-P (any published build) would route bare-`Agent` traffic through the raw compat
serializer with **zero package middleware** (review B2) — such hosts are unsupported: the
package probes the WS-Q capability marker at activation and fails with an actionable error
naming the fork requirement (D1 fork-only). Isolation claim, narrowed (B2): _scoped_ call
trees are isolated via `AsyncLocalStorage`; **unscoped** bare Agents route to the newest eligible
session — with more than one eligible session the fork requires an explicit target or fails on
ambiguity (WS-Q item 5), never guesses.

**Thinking-map precedence (`kimi-override` only — review I1).** In override mode the
catalog-advertised map wins over native absence; native wins when the catalog is
unavailable/stale/silent; the package never synthesizes a map from local defaults. Offline start
adds no map to `kimi-for-coding`. Native mode has no catalog application path — catalog data
there is informational only (WS-C) unless optional fork-side native `refreshModels` lands
(post-release).

## 7. Workstreams

Each lists repo, tasks, and acceptance. Order of execution is §8.

### WS-P (Pi fork): composed default stream function — implements D8. **DONE (2026-08-05)**

Implemented on `personal` as commits `eb44ff188` → `66dcace79` (+ hardening `5c097d75a`); the
as-built design supersedes the original sketch and is stronger:

- New module `packages/coding-agent/src/core/default-stream-fn.ts` (159 lines);
  `sdk.ts:47` installs `composedDefaultStreamFn` as the process default.
- **Dispatch order**: (1) the _calling session's_ target, carried through async call trees via
  `AsyncLocalStorage` (`runWithDefaultStreamTarget`, entered by
  `AgentSession.runInDefaultStreamScope` around every agent run — concurrent sessions never
  route each other's bare-Agent traffic); (2) the most recently installed target whose runtime
  _serves the model_ — **superseded by WS-Q item 5**: a single eligible target routes, several
  fail on ambiguity; (3) raw compat `streamSimple` for models no runtime serves and calls
  before any runtime exists.
- **`runtimeServesModel` guard**: overlay providers always route (exactly what compat cannot
  serve); plain builtin providers route only with configured auth AND a catalog entry serving
  the model's `api` — keyless/ad-hoc models stay on compat. Uses new
  `ModelRuntime.hasProviderOverlay` / `.hasConfiguredAuth` (`model-runtime.ts:446`, `:467`).
- **Bare callers inherit the session's extension provider hooks** (`onPayload`/`onResponse`)
  unless they carry their own — injected only on the bare-caller path, so compaction and branch
  summarization are not double-hooked.
- **Lifecycle**: one target per session (`sdk.ts:429-435`), released on dispose or failed
  construction; idempotent release removes only its own installation; a `released` flag stops
  stale `AsyncLocalStorage` contexts from routing through a disposed session; `WeakRef` +
  `pinnedTargets` make GC safe without routing changing with GC timing. `isDefaultStreamFn()`
  detects default-stream Agents that still need explicit auth resolution.
- **Tests**: `packages/coding-agent/test/default-stream-fn.test.ts` (12 cases): compat fallback
  pre-runtime; bare Agent through the composed provider; unknown-model fallback;
  last-created-wins + disposal restore chain; session-wrapper benefits (settings, header hook,
  payload hook); builtin catalog guard; repeated-install release isolation; double-dispose;
  extension-handler and extension-tool scoping to the emitting/prompting session;
  released-target fallthrough; scoped-cannot-serve fallthrough.

All original acceptance criteria are met: a background agent on `kimi-coding/k3` with no
explicit `streamFn` gets the full session pipeline (composed provider → overlay middleware,
configured auth incl. credential baseUrl overrides, retries, timeouts, attribution headers,
extension hooks); `No API provider registered` is unreachable for any served model. Still
load-bearing for the kimi transport: apart from model-carried compat flags, every Kimi
normalization is middleware.

Scope corrections from review (B2): the guarantee above holds **only on the fork** — published
0.82/0.83 install raw compat `streamSimple` as the process default, so bare-Agent traffic there
silently bypasses package middleware; such hosts fail the WS-Q activation gate (D1 fork-only).
And the isolation property is
narrower than first stated: only _scoped_ call trees are isolated; unscoped bare Agents follow
last-created-wins. WS-Q adds the capability marker and the multiple-eligible-sessions ambiguity
policy.

### WS-Q (Pi fork): companion prerequisites beyond WS-P — **DONE (2026-08-05)**

Added 2026-08-05 from the external review (B2, B3, B5, I5); implemented the same day on fork
branch `pr-0.5-ws-q` (commits `2ef4f4b30` → `05e3c694b`, including the PR-0.5 review fixes —
B3 gating tests, orphan-option rejection, settled error policy, changelogs) and **merged into
`personal` as `3a5a7cba6`** — the fork HEAD package PRs build against (supersedes the
`442cedcac` anchor for WS-Q surfaces; all other plan citations remain valid at that SHA). All
items are fork changes with fork-side tests; the package consumes them behind **structural
feature detection** — never version checks, because the fork is semver-indistinguishable from
published 0.83.0 (§2). Verification: fork root `check` green (biome, tsgo, shrinkwrap,
install-lock); full suites green — pi-ai 864 tests, coding-agent 1986 tests.

As-built notes on top of the item list below:

- The marker lives in `packages/coding-agent/src/core/fork-capabilities.ts`, exported from the
  package index (probeable via the aliased `@earendil-works/pi-coding-agent` extension import;
  `undefined` on published pi). Final entries: `composed-default-stream-fn`,
  `provider-event-model`, `force-oauth-refresh`, `kimi-oauth-error-hardening`,
  `unscoped-bare-agent-ambiguity`. Append-only.
- `event.model` is a **required** field on all three provider events; pi-ai already handed the
  model to `onPayload`/`onResponse`, so the change is confined to coding-agent (types, runner,
  sdk call sites).
- Forced refresh is implemented in pi-ai's `resolveStoredOAuth` under the existing
  `CredentialStore.modify` double-checked lock; `AuthResolutionOverrides` /
  `ModelRuntimeAuthOverrides` gained `forceOAuthRefresh` + `rejectedAccessToken`, threaded
  through `ModelRuntime.getAuth` and `ModelRegistry.getProviderAuth`.
- Item 5 **replaces** WS-P's last-created-wins for the multi-eligible unscoped case (single
  eligible target still routes; the scoped path is untouched). The two WS-P tests that encoded
  last-created-wins were reworked to the new contract; the full coding-agent suite confirms
  Pi's own subagent/handler flows are unaffected (they dispatch through the ALS scope).
- Kimi OAuth error policy, settled for WS-D to inherit: surfaced messages carry field names,
  HTTP status, and the standard OAuth `error` code only — response bodies and
  `error_description` free text are never echoed (token-endpoint 5xx bodies dropped entirely;
  the request carries the device code, which a misbehaving server can echo). Pinned by
  sentinel tests including an `error_description` sentinel.
- `rejectedAccessToken` without `forceOAuthRefresh: true` rejects with code "auth" instead of
  silently no-opping (WS-D's 401 flow must pass both).

1. **Capability marker (B2).** Export a machine-readable capability set from
   `packages/coding-agent` (e.g. `piForkCapabilities: ReadonlySet<string>` containing
   `"composed-default-stream-fn"` plus later WS-Q entries as they land). The package probes it at
   activation; it is the D1 fork-only activation gate (marker absent ⇒ actionable failure), and
   PR 2's fallback deletion lands behind it.
2. **Request model on provider events (B3).** Add the actual request `model` to
   `BeforeProviderRequestEvent`, `BeforeProviderHeadersEvent`, and `AfterProviderResponseEvent`;
   thread it through `sdk.ts` (which already receives and currently discards it) and
   `ExtensionRunner`. Package hooks then scope on `event.model.provider`, never `ctx.model`.
   Tests: both cross-provider directions for bare Agents — a Kimi session launching a non-Kimi
   Agent must not apply Kimi payload mutations or identity headers; a non-Kimi session launching
   a Kimi Agent must apply them.
3. **Forced OAuth refresh (B5).** Extend to
   `getProviderAuth(provider, {signal?, forceOAuthRefresh?, rejectedAccessToken?})`. The refresh
   runs under `CredentialStore.modify` and refreshes only if the stored access token still equals
   `rejectedAccessToken` (another caller may have refreshed first — then return the newer token
   without a second network refresh). Tests against the real fork registry: concurrent 401s cause
   exactly one refresh; cancellation while waiting; already-refreshed short-circuit.
4. **Kimi OAuth error hardening (I5) — blocks WS-D.**
   `packages/ai/src/auth/oauth/kimi-coding.ts:88-138` serializes malformed device/token responses
   into error messages, so partial token responses can put access tokens, refresh tokens, or
   device codes in surfaced errors. Report missing field names and HTTP status only. Regression
   tests use sentinel secrets asserted absent from every surfaced message.
5. **Unscoped bare-Agent ambiguity (B2).** When no `AsyncLocalStorage` scope applies and more
   than one session's runtime is eligible for the model, require an explicit target (documented
   API) or fail with an actionable error — never silently pick the newest session.

### WS-A (package): canonical API IDs and provider registration

1. Remove `getKimiApiType()` and custom API literals from `src/constants.ts`; route all models
   through `anthropic-messages` / `openai-completions`.
2. Delete the global API fallback (`index.ts:430-516`). Post-WS-A the fallback is dead code
   (canonical IDs never match it), so deletion is unconditional — it lands together with the
   WS-Q capability probe (B2): marker absent ⇒ activation fails with an actionable error naming
   the fork requirement (D1 fork-only). Never a silent behavior change.
3. Split `index.ts` into a thin facade + `src/companion.ts` (native hooks, minimal overlay) +
   `src/provider-override.ts` (`kimi-override`).
4. Startup invariant: unknown provider mode ⇒ `ConfigError`; duplicate factory installation in
   one `ExtensionAPI` ⇒ one actionable error.

Acceptance: no model has a `kimi-*` API; global registry unchanged after load/reload; bare-`Agent`
dispatch works (via WS-P); unregister/reload restores exact native state.

### WS-B (package): native model metadata

1. Native mode: no model construction at all (overlay carries no `models`).
2. Override mode: clone the native snapshot; overlay only server-advertised fields; apply
   thinking-map precedence (§6); merge compat additively; reject catalog models with no native
   baseline and models whose catalog `protocol` conflicts with the single override transport —
   startup warning naming the IDs, model left out of the override (review I2; Q1 observed
   neither case; "conservative metadata" guessing is withdrawn — note zero cost is not a catalog
   marker, native `k3-256k` is all-zero).
3. Remove catalog data from OAuth credential extras for new credentials; ignore old extras.
4. Q2 resolved as option (b): keep the catalog-driven `input` values including `"video"`, keep the localized cast at `src/models.ts:139`, and land `tests/video-modality-canary.test.ts` (see decision log Q2 for the verified basis).

Acceptance: deep parity in native mode (modulo catalog thinking maps); override preserves K3
1048576/131072 and `k3-256k` 262144/131072; `k3-256k` survives offline startup; K2.7 keeps 32768

- both compat flags; `deferredToolsMode:"kimi"` present on override models; catalog failure never
  degrades the baseline.

### WS-C (package): catalog refresh and provider model storage

Override mode: move catalog I/O into `src/catalog.ts` implementing `refreshModels(context)`
against the **fork contract only** (D1 fork-only; contract table in §4.2): readonly `stored`
snapshot + generation-checked `context.publish()`, `refreshModels` returns `void`. Use
`context.credential`; honor `allowNetwork`/`force`/`signal`; conditional fetches via stored
`etag` (fallback `lastModified`); persist only native-compatible models via `ModelsStoreEntry`
(the store is shared with the native provider — never persist override transport fields; derive
them in memory per read); validate cached entries against the current shape and discard
incompatible ones; stale data merges onto the native snapshot; failures keep the last valid
snapshot; never block registration on discovery. `/kimi-settings` may force refresh and reports
live/cached/native.

Native mode: catalog data is informational only until the Pi fork gains native Kimi
`refreshModels` (optional fork work, post-release).

Scope split (review B6): the package-side WS-C above is **mandatory before release**; the
fork-side enhancements (native Kimi `refreshModels`, response-stream middleware) are optional
and post-release.

Acceptance: `allowNetwork:false` ⇒ zero fetches; `force:true` bypasses freshness; abort/timeout
keep last valid list; no credential contains `modelCatalog`; uninstalling the override leaves no
`openai-completions` models or override base URLs in the shared store; catalog code typechecks
and passes tests against the fork build at the pinned SHA (WS-J).

### WS-D (package): canonical auth

1. Remove package OAuth/API-key registration in both modes (retires `oauth.modifyModels`);
   remove all `auth.json` reads/writes/locking and legacy `AuthStorage`/`readStoredCredential`
   casts; then remove `proper-lockfile`.
2. Add `src/auth.ts`: resolve by purpose — `chat-upload` (bearer or key), `usage` (whatever the
   endpoint supports), `subscription-tool` (bearer required, clear key-not-supported error) —
   via `getProviderAuth` at moment of use, reading the nested shape correctly (§4.3), preserving
   `auth.baseUrl` and carrying `env`; display `result.source` as the auth-source label.
3. 401 handling (requires WS-Q item 3 — plain re-resolution cannot force a refresh of an
   unexpired-but-invalidated token, review B5): drain or cancel the 401 response body, then call
   `getProviderAuth("kimi-coding", {signal, forceOAuthRefresh: true, rejectedAccessToken})`
   once; retry only if the returned credential differs from the rejected one; else actionable
   `/login kimi-coding` error; never write credentials directly (the forced refresh runs under
   Pi's `CredentialStore.modify`). Catalog calls classify **401, 402, and 403** as auth-class,
   but **only 401 triggers a credential refresh** (review I6); don't retry quota-exhausted 429s.
4. Isolate Kimi Code CLI credential parsing in one module (future import command, fork-side).
5. Quota-429 classification mirrors upstream ownership (review I6): `classifyKimiQuotaError`
   handles the Moonshot shape `error.type = "exceeded_current_quota_error"` (message wording
   varies by account state; include the documented nested shapes); OpenAI-style
   `insufficient_quota` is classified by the v2 OpenAI base (`openai-common.ts`), so the package
   handles it in its OpenAI-path error mapping, not in the Kimi classifier. Both are
   deterministic failures, never retried and never requeued as rate limits
   (`APIProviderQuotaExhaustedError`).

Acceptance: file/custom/in-memory stores all work for usage, uploads, tools; stored API key works
beyond `process.env`; no package code opens `auth.json`; refresh happens exactly once under Pi's
lock; native OAuth stays `Authorization: Bearer`.

### WS-E (package): request/response middleware

**Ownership rule (review B4): the provider overlay is the fail-closed owner of every mandatory
wire normalization.** All payload transforms live in one idempotent pure function
(`normalizeKimiPayload`); the overlay always applies it — including when `options.onPayload` is
absent, which is exactly the compaction / branch-summarization / direct-caller path (those call
the session stream function with no payload/response hooks, §4.3). Hooks are observability and
early application only, delegating to the same function (idempotence makes double application
safe). Pi records and ignores hook exceptions (fail-open) — acceptable only because the overlay
re-applies the transform fail-closed; a hook failure must never yield an unnormalized wire
payload.

**Hook split.** `before_provider_request` (scope by `event.model.provider === "kimi-coding"` —
WS-Q item 2; **never `ctx.model`**, which is the owning session's model, not the request's,
review B3; return a new payload; non-Kimi untouched): delegates to `normalizeKimiPayload` —
developer-role rewrite, tool-schema root-type normalization, `normalizeKimiToolSchema`, K2.7
sampling/tool_choice constraints, token-field renames, thinking guards.
`before_provider_headers` (same `event.model` scoping): identity mode + user custom headers;
preserve auth headers; respect null suppression; reject overrides of auth/content-negotiation/
`X-Msh-*`. Reasoning-key dialect is **response-derived mutable state** (review I6): owned
response-side, keyed by effective endpoint/provider instance inside factory state — never
module-global; interleaved instances and endpoint changes must not cross-contaminate the dialect.
Stream overlay keeps what hooks can't express: image pipeline (async, size-dependent, failure
must reach the request), empty-response filtering, first-event buffering, stream-option access —
plus the fail-closed `normalizeKimiPayload` application above. The overlay is a closure over
factory state, tolerates `StreamOptions` downcast (§4.2), delegates straight to Pi's serializer
(no recursion into the composed provider), preserves auth exactly, performs no OAuth refresh,
propagates abort. Contract tests: compaction and branch-summary requests carry every mandatory
normalization with zero hooks present; a throwing Kimi-scoped hook never produces an
unnormalized wire payload; both cross-provider bare-Agent directions (B3).

**Normalizations.** Implement every "No/Verify" row of the §4.4 table, each with a contract test
citing the upstream file + pinned SHA.

**Wire-faithfulness oracle (kimi transport).** The override path is held to parity with the v2
Kimi provider's output via a **hermetic** oracle (review I8). The existing capture tooling
(`scripts/kimi-compat/capture_proxy.mjs`, `dump_raw_request.mjs`) is live and nondeterministic —
timestamps, live responses, raw header order, request/trace IDs, prior capture state — and the
corpus holds only `all-tools.json`. Build a driver that runs the pinned kimi-code checkout
against **scripted response chunks** (no network), canonicalizes output under documented rules
(sorted headers, volatile fields stripped), and commits fixture metadata: source SHA, corpus
hash, Node version, config, canonicalization rules. CI regenerates twice and requires the second
run byte-clean. Fixtures are asserted against our serializer+middleware output for the same
conversations (system prompt, tools, multi-turn tool results, thinking, images); regenerate on
every vendor-pin advance so upstream wire changes surface as fixture diffs. Fixtures, not a
kosong devDependency — keeps `openai`/`zod` out of the tree entirely. The documented-divergence
allowlist covers **nonmandatory fields only** (e.g. no auto `prompt_cache_key`); a §4.4 No/Verify
normalization can never be allowlisted (review I13).

**Cache.** Stop injecting `prompt_cache_key` by default (measured no-op; upstream never
auto-injects; the Anthropic transport uses `metadata.user_id` anyway). Keep Pi's native
cache-control.

**Image pipeline (D7), in order:**

1. _Format gate_ — closed set §4.5, decided by **magic-byte sniffing**, never declared MIME
   alone (review I6); wired through three layers: `input` (blocks user-pasted
   entry), `context` (sanitizes history on every main-loop call — replace part with a text
   notice, dedupe consecutive, mirroring `convertToLlmWithBlockImages`), stream overlay
   (backstop for compaction/direct callers). No Pi change needed; stored history is not
   rewritten (document that).
2. _Compress to budget_ — port upstream's ladder and constants (§4.5); honor
   `KIMI_IMAGE_MAX_EDGE_PX` and `[image] max_edge_px`; captioned, never silent; codecs lazily
   imported. `read_byte_budget`: apply the tighter budget to `toolResult`-role images if the
   `context` event's message shape distinguishes them (Pi's own blockImages branch keys on that
   role, `sdk.ts:279`); if not distinguishable, apply 3.75 MiB uniformly and **omit** the config
   key — never accept a key nothing consumes. A fork-side ingestion hook is the last resort,
   only if screenshot-heavy sessions measurably outgrow kimi-code equivalents.
3. _Upload what still exceeds the ceiling_ — existing `purpose:"image"` + `ms://`; keep the
   cross-request content-keyed cache but make it factory-owned (WS-F). On upload failure: fall
   back to compressed inline if it fits, else surface the provider error unmodified — never a
   partial payload.
4. _Below threshold: inline as-is._ `uploads.thresholdBytes` applies after compression.
5. Video upload stays as shipped (Q2 resolved: option b). It mirrors upstream's `uploadVideo` —
   `purpose: 'video'`, the `video/`-MIME guard, and the `ms://<file-id>` / `video_url` return
   shape (`packages/kosong/src/providers/kimi-files.ts:76-136`). It remains reachable only from
   programmatically-constructed payloads until Pi gains a video ingestion path.

Acceptance: non-Kimi payloads/headers byte-identical; every transformation has one owner and is
idempotent; schema output stays under the measured server limit; empty-response placeholders
never reach the transcript; cancellation aborts upload + request; unsupported image formats are
refused at all three layers and provably cannot reach the wire (including via compaction).

### WS-F (package): state isolation

Replace `resolvedStore` and `runtimeOverride` with factory-owned `KimiRuntimeState` threaded into
the middleware closure; config override patch becomes a `loadKimiCodeConfig` parameter; schema
and upload caches content-addressed and instance-owned; device identity lazy and mode-gated;
`KimiCode(patch)` stays the public factory (companion by default;
`KimiCode({provider:{mode:"kimi-override"}})` for override); duplicate load in one runtime ⇒
error, separate agents in one process ⇒ isolated.

Mode transitions re-register from scratch (review I3): Pi's `registerProvider` merges defined
fields over the previous registration and preserves omitted ones, so registering a minimal
native overlay after an override would retain stale `models`/`baseUrl`/`refreshModels`. Every
transition is `unregisterProvider("kimi-coding")` followed by a fresh registration.

Acceptance: two factories with different cwd/mode/threshold/identity don't leak state; reloading
one doesn't affect the other; no module-global controls request behavior; transition tests for
override→native, native→override, project-trust changes, and cwd/session changes show no
retained override fields.

### WS-G (package): Moonshot tools and settings

1. Tools use the fifth `ctx` argument and resolve auth per call (WS-D); keep names
   `moonshot_search`/`moonshot_fetch`; wire contract unchanged (§4.4). Service auth semantics
   (review I4 — the earlier per-service raw `apiKey` override contradicted Pi-owned credential
   storage and WS-D's bearer-only `subscription-tool` purpose): default = provider OAuth bearer
   via `getProviderAuth`; per-service override = a named Pi-stored credential or an `env:VAR`
   reference — **raw service API keys are never persisted in home or project config**. The
   `[services]` schema (per-service `baseUrl`, `authRef`) is defined in WS-H, not improvised
   here. Distinct 401 handling; retry shape per §4.4. All of WS-G lands in a pre-release PR and
   appears in the Definition of Done.
2. Delete `kimi_datasource` (D10): remove from `KIMI_TOOL_NAMES`, config schema, settings UI;
   ship the MCP configuration for the official plugin in docs and as a one-time notice when an
   old config enables it (warn, ignore key, continue).
3. Duplicate tool names: check `pi.getAllTools()`, warn, don't claim activation. Tools stay off
   by default; project-local enablement stays behind project trust.
4. Settings: show provider mode, identity mode, auth source (`result.source`), catalog source
   (live/cached/native), active prompt addendum (WS-L); structured usage rows (kimi-code
   `b0f43aea2` shape) when refreshing the pin; no auth refresh on open; re-register only what
   changed.
5. Export `KimiTools()` — tools + settings only, no provider registration.

### WS-H (package): configuration and migration

Schema: `provider.mode` (`native` default | `kimi-override`), `provider.identityHeaders`
(`native` | `minimal` | `kimi-code-compatible`), `image.max_edge_px`, `uploads.thresholdBytes`,
`tools.{moonshot_search,moonshot_fetch}`, `services.{search,fetch}` (per-service `baseUrl` +
`authRef` = named Pi credential or `env:VAR` reference, never a raw key — review I4), `prompts`
(WS-L). Remove global context/output overrides and the implicit protocol default. Sequencing
(review B6): the minimum `provider.mode` schema lands with its first consumer in **PR 2**;
`provider.identityHeaders` lands with the identity middleware PR; `services` lands with WS-G.
This workstream completes the schema and migration — it introduces no key that nothing consumes.

Migration (0.7.0, breaking): missing mode ⇒ `native`; explicit legacy `protocol` in a config file
⇒ one-time warning naming `provider.mode: "kimi-override"`; programmatic `{protocol}` ⇒
validation error with the same message; never rewrite user files. `kimi_datasource` enablement ⇒
one-time MCP pointer notice. Image changes to state in release notes: unsupported formats now
refused with a notice (was: delayed session poisoning); oversized images compressed before
upload. Project trust: switch to synchronous `ctx.isProjectTrusted()`; project config cannot set
mode/endpoints/headers/identity before trust; test each sensitive key.

### WS-I (package): documentation

README (companion framing, **the fork requirement and the WS-Q capability gate — published Pi
fails activation (D1 fork-only)**, when override applies, privacy table generated from the D5
truth table, bare-Agent behavior post-D8); `docs/architecture.md` (native ownership + middleware
flows; **actual request-model propagation and fail-closed overlay ownership, B3/B4**; fix
device-ID path); `docs/ENV.md` (no unused vars; per-purpose credential requirements; **service
`authRef` semantics**); programmatic docs (`KimiCode()`, override, `KimiTools()`, isolation);
migration and rollback instructions; **the MCP datasource plugin's separate Kimi Code login
requirement (I7)**; troubleshooting: where the captured `x-trace-id` is surfaced; TESTING
(native vs override E2E; `prompt_cache_key` is not a cache authority). Everything above ships
**before** the release PR (review B6).

### WS-J: versioning, dependencies, CI

Pi support is fork-only (D1): peers stay `>=0.83.0 <0.84.0` as a formality; **dev deps and CI
resolve Pi from the fork build at the pinned SHA** (packed tarballs or a git pin — the published
0.83.0 dev pins are dropped, since the fork's `RefreshModelsContext` and WS-Q surfaces don't
typecheck against npm 0.83.0; making the fork build fetchable in CI is PR 1 infra work).
Remove `proper-lockfile` (WS-D); add codecs pinned (D7); lockfile ops with `--ignore-scripts`.
CI: Node 24 × the fork at the pinned SHA (blocking, includes `tests/agent-fallback.test.ts` —
review B2); check/lint/format/tests; tarball smoke test; non-blocking canary against npm-latest
Pi for drift visibility (allowed to fail, visible). Release automation (review B6):
`release-command.yml` and `release-on-tag.yml` currently publish immediately after checking the
tag version — gate publishing on exact-tag CI success, a packed-artifact installation smoke
test, the fork leg, and the approved live E2E run; updating `ci.yml` alone is not a release
gate. Live E2E (opt-in, secret-gated) — run the
**full matrix in `kimi-override` mode** (the owner's operative path), with native mode as the
regression baseline: native OAuth chat; stored-key chat; override chat; multi-turn tool continuation; deferred tools
(`messages[].tools`); image upload contract on the coding endpoint (`purpose:"image"` + `ms://`
honored — regression guard for kimi-cli#1087); unsupported-format refusal; oversized-image
compression before upload; Moonshot search/fetch; usage; catalog refresh + offline reuse; the Q1
`/models` fixture; 64-char tool-call-ID cap on the wire; reasoning-key echo across turns.

### WS-K: vendoring and drift detection

Vendor into `src/vendor/kimi-code/` — **byte-verbatim: no injected headers, no import
rewriting** (review I9: the earlier scheme was self-contradictory — files cannot be verbatim
_and_ carry generated headers _and_ have rewritten imports _and_ byte-match upstream).
Upstream-relative imports are satisfied by **shim modules placed at the expected relative
paths** (the ~10-line error-class shim; v2 `reasoning-key.ts` has zero imports); provenance
(upstream path, source SHA, per-file SHA-256) and the full MIT notice live in
`vendor/manifest.json` plus a shipped `THIRD_PARTY_NOTICES.md`, not inside the files. Local
edits forbidden — adapters live beside:

| Upstream file                                                     | Provides                                                                                                                                                                                     | Imports                              |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `agent-core-v2/src/kosong/provider/providers/kimi/kimi-schema.ts` | `normalizeKimiToolSchema` (replaces `src/schema-dedup.ts`)                                                                                                                                   | 2 error classes → shim               |
| `agent-core-v2/src/kosong/provider/bases/openai/reasoning-key.ts` | `ReasoningKeyDialect`                                                                                                                                                                        | none                                 |
| `agent-core-v2/src/kosong/provider/bases/tool-call-id.ts`         | `sanitizeToolCallId` + history-wide normalization (the 64-char default lives in `bases/openai/openai-legacy.ts:87-88`)                                                                       | 1 error class → shim, rest type-only |
| `agent-core-v2/src/kosong/provider/providers/kimi/kimi-errors.ts` | `classifyKimiQuotaError` (WS-D item 5)                                                                                                                                                       | error classes → shim                 |
| `oauth/src/identity.ts` (engine-shared)                           | headers, device ID, UA, custom-header parsing, `replaceUserAgentProduct` (preserve the package's sw_vers-free macOS read in the adapter; note the 0.33.0 `productName`/`platform` interface) | node builtins + type-only            |
| `oauth/src/constants.ts` (engine-shared)                          | client id, OAuth host                                                                                                                                                                        | type-only                            |

Never vendor the full Kimi providers (v1 `kosong/kimi.ts`, v2 `kimi.contrib.ts`) or anything importing an LLM SDK.

**v1/v2 source choice (revised 2026-08-05: vendor v2).** The live engine's copies live in
`agent-core-v2/src/kosong/provider/`; v1 (`packages/kosong`) is the legacy engine behind
`KIMI_CODE_LEGACY_FLAG` and will only drift or die. **Vendor the v2 twins** — they are where
fixes land (the quota classifier is v2-native and only reached v1 via a retrofit hook), and the
wire-faithfulness oracle captures come from the live v2 engine, so vendor source and oracle must
agree. The extraction cost was measured and is trivial: two internal error classes used 12 times
across the three files (`Error2`, `ProtocolErrors`, `BugIndicatingError`), absorbed by a ~10-line
local shim that the sync script's import-rewriting maps to; v2 `reasoning-key.ts` has zero
imports. Do not add a v1-parity check — v1 is not a source of truth. Expect more frequent
`check:vendor` alerts from the v2 tree's churn; that is the mechanism working, not noise.
`identity.ts` and oauth `constants.ts` are engine-shared (`packages/oauth`) and unaffected by
this choice; note `identity.ts`'s 0.33.0 interface (`productName` + required `platform`) in its
adapter from day one.

Mechanism:
`vendor/manifest.json` (pinned SHA — `53c832dfd` initially — + per-file SHA-256 of upstream
content, which must equal the vendored file's own hash — byte-verbatim is mechanically
checkable), `scripts/sync-upstream.mjs` (re-copy verbatim from a checkout/tarball, regenerate
shims if upstream import paths moved, refresh manifest — also derives `KIMI_UPSTREAM_VERSION`),
`npm run check:vendor` (fails on upstream drift; run on a CI schedule, not per-PR). `docs/upstream-interfaces.md` lists every upstream symbol used, its
signature at the pin, and what breaks if it changes. The checkout and this plan's citations are already at `53c832dfd` (0.33.0); at PR 5, re-run the
anchor audit before generating the manifest if upstream has moved again.

### WS-L: K3 system-prompt addenda (D9)

Mechanism (verified, §4.3): `before_agent_start` handler gated on
`ctx.model?.provider === "kimi-coding"` **and** a data-driven model-family match; returns
`{systemPrompt: event.systemPrompt + "\n\n" + addendum}` — append only; self-cleans on model
switch. Addenda are versioned data with per-rule rationale; `prompts` config section, each
addendum **off** until proven; active addendum visible in `/kimi-settings`; applies in both
provider modes. Known limits (document): fires once per user prompt; compaction/summarization
bypass it; ordering vs other prompt-modifying extensions not guaranteed. Before building, read
kimi-code `a77ee0382` (`hostIdentity` domain for host-overridable system prompts) and
`02d77b20d` (plugins contribute system-prompt instructions via manifest
`systemPrompt`/`systemPromptPath`, capped 32 KB per field / 64 KB aggregate) — both post-pin. If
Moonshot ships its own K3 guidance through these channels, mirror the content and keep our
`before_agent_start` mechanism as the Pi-side delivery; adopt their size caps for our addenda. Enabling any addendum by default
requires: reproducible failure corpus, A/B runs beating sampling noise, a non-K3 control, and
recorded per-turn token cost; corpus committed and re-runnable so mitigations can be retired.

## 8. PR sequence

Every PR independently shippable; no released state may contain unknown custom API IDs without
the fallback still present. Resequenced 2026-08-05 (review B6): 0.7.0 is published only by the
final release PR, after migrations, docs, and rollback verification all land.

| PR   | Repo    | Content                                                                                                                                                                                                                                                                                                                                                                                                                                 | Gate     |
| ---- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 0    | Pi fork | **DONE 2026-08-05.** Fork merged upstream `main` (⊇ v0.83.0); WS-P implemented as-built (`default-stream-fn.ts` + 12 tests); citations re-anchored; Appendix harness re-run green                                                                                                                                                                                                                                                       | ✓        |
| 0.5  | Pi fork | **DONE 2026-08-05, merged into `personal` (`3a5a7cba6`).** WS-Q prerequisites, all five items (capability marker; `event.model` on provider events; forced OAuth refresh; Kimi OAuth error hardening + sentinel-secret tests; unscoped bare-Agent ambiguity policy) + PR-0.5 review fixes; root check + full pi-ai/coding-agent suites green (868/1990). See WS-Q as-built                                                              | ✓        |
| 1    | package | **DONE 2026-08-05** (merged to `main`, `e8a33b9`). As built: `pi-fork.json` pin (`3a5a7cba6`) + `scripts/setup-pi-fork.mjs` install Pi as `file:` links into a fork checkout (fork closure; `PI_FORK_DIR` for the dev loop, clone-by-SHA + build cache in CI); package.json/lockfile stay on published dev deps so plain `npm ci` works; CI = blocking fork leg + non-blocking npm-latest canary. `tests/stream-overlay.test.ts` (Appendix port, current behavior per I10: silent mismatch skip; request-time overlay throw = terminal error event, no native fallback — I11); `tests/isolation-characterization.test.ts` (process-global override pin, breaks loudly at WS-F); `tests/live-contracts.test.ts` (opt-in `KIMI_LIVE=1`: D5 identity probe + `purpose:"image"`/`ms://` contract — **committed, not yet run live**; parity/fallback/credential characterization already covered by the existing suite). 285 tests green on the fork build; no behavior change | ✓ |
| 2    | package | WS-A + WS-B: canonical IDs, delete global fallback, WS-Q capability-probe activation gate, minimum `provider.mode` schema (B6), metadata preservation, `deferredToolsMode`, video-modality canary test (Q2 ✓)                                                                                                                                                                                                                           | PR 0.5 ✓ |
| 3    | package | WS-D: canonical auth incl. the forced-refresh 401 flow; remove `auth.json` + `proper-lockfile`; isolate CLI parsing                                                                                                                                                                                                                                                                                                                     | PR 0.5 ✓ |
| 4    | package | WS-F + WS-E hook split (`event.model` scoping): state isolation, `companion.ts` / `provider-override.ts` / `catalog.ts` split, `provider.identityHeaders` landing with the identity middleware, `KimiTools()`                                                                                                                                                                                                                           | PR 0.5 ✓ |
| 5    | package | WS-K + WS-E remainder: vendoring + manifest + `check:vendor` + `THIRD_PARTY_NOTICES.md`; ported normalizations under fail-closed overlay ownership; hermetic oracle driver + fixtures; image pipeline (gate/compress/upload); delete `kimi_datasource`; advance kimi-code pin                                                                                                                                                           | —        |
| 6    | package | WS-L: addendum mechanism (all off) + failure corpus + A/B runner                                                                                                                                                                                                                                                                                                                                                                        | —        |
| 7    | package | WS-H completion + WS-G services + native-default flip: full config schema incl. `[services]`, `native` default, override explicit, migration notices. **No release here** (B6)                                                                                                                                                                                                                                                          | PRs 2–5  |
| 8    | package | WS-C store-backed catalog (mandatory pre-release; fork contract)                                                                                                                                                                                                                                                                                                                                                                        | PR 0.5 ✓ |
| 9    | package | WS-I docs + bidirectional upgrade/rollback tests                                                                                                                                                                                                                                                                                                                                                                                        | —        |
| 10   | package | **Release 0.7.0** — the only publishing step: gated on exact-tag CI, packed-artifact install smoke, the fork leg, and the approved live E2E run; includes the `release-command.yml`/`release-on-tag.yml` gating changes (WS-J)                                                                                                                                                                                                          | PRs 7–9  |
| post | Pi fork | Optional, post-release: native Kimi `refreshModels`, response-stream middleware (retires the overlay), CLI credential import, full video support (VideoContent + TUI + serializers) as a separately-scoped project                                                                                                                                                                                                                      | —        |

Verification for every code PR: `npm run check && npm run lint && npm run format:check &&
node --test tests/*.test.ts`; dependency changes via
`npm install --package-lock-only --ignore-scripts`; release candidates smoke-tested from the
packed tarball outside the repo.

## 9. File map

| File                                                                                                                    | Change                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                                                                                                              | Thin facade: config load, lifecycle, commands, mode selection. Fallback block (`:430-516`) deleted in PR 2           |
| `src/constants.ts`                                                                                                      | Drop custom API IDs + module-load protocol; keep true constants; `KIMI_UPSTREAM_VERSION` derived by vendor sync      |
| `src/config.ts`                                                                                                         | New schema (WS-H); no module-global override; migration validation                                                   |
| `src/companion.ts` (new)                                                                                                | Native-mode hooks + minimal overlay                                                                                  |
| `src/provider-override.ts` (new)                                                                                        | `kimi-override` snapshot/clone/replace                                                                               |
| `src/catalog.ts` (new)                                                                                                  | Store-backed catalog refresh (WS-C)                                                                                  |
| `src/models.ts`                                                                                                         | Merge server metadata onto native snapshot; no synthesized fallback; keep the guarded video-input cast (Q2 option b) |
| `src/stream.ts`                                                                                                         | Per-factory middleware closure; canonical APIs; no global state, no direct refresh                                   |
| `src/payload.ts`                                                                                                        | Hook-safe transforms separated from stream-dependent ones; no default `prompt_cache_key`                             |
| `src/schema-dedup.ts`                                                                                                   | Replaced by vendored `kimi-schema.ts` + adapter (cache safety in the adapter)                                        |
| `src/oauth.ts`                                                                                                          | Pi-credential ownership removed; CLI parsing isolated then retired                                                   |
| `src/auth.ts` (new)                                                                                                     | Purpose-based auth resolution (WS-D)                                                                                 |
| `src/device.ts`                                                                                                         | Adapter over vendored `identity.ts`; identity modes; lazy UUID device ID                                             |
| `src/files.ts` (new)                                                                                                    | Uploads: canonical auth, abort, failure fallback, factory-owned cache                                                |
| `src/image-policy.ts` (new)                                                                                             | Format gate (three-layer wiring)                                                                                     |
| `src/image-compress.ts` (new)                                                                                           | Compression ladder + budgets + config/env                                                                            |
| `src/usage.ts`                                                                                                          | Injected auth/context; structured rows                                                                               |
| `src/tools/common.ts`, `src/tools/moonshot.ts`                                                                          | ctx-based auth, `[services]` config, 401 semantics                                                                   |
| `src/tools/datasource.ts`                                                                                               | **Delete** (D10)                                                                                                     |
| `src/settings-ui.ts`                                                                                                    | Mode/identity/auth-source/catalog-source/addendum display                                                            |
| `src/project-trust.ts`                                                                                                  | Collapse to synchronous `ctx.isProjectTrusted()`                                                                     |
| `src/vendor/kimi-code/**`, `vendor/manifest.json`, `scripts/sync-upstream.mjs`, `docs/upstream-interfaces.md` (all new) | WS-K                                                                                                                 |
| `package.json` / lockfile                                                                                               | Peers, exact dev pins, codecs, `check:vendor` script; no LLM SDK ever                                                |
| `.github/workflows/ci.yml`                                                                                              | Fork-build leg (pinned SHA) + tarball smoke + npm-latest canary + scheduled `check:vendor`                           |
| `.github/workflows/release-command.yml`, `release-on-tag.yml`                                                           | Publish gated on exact-tag CI, packed-install smoke, fork leg, approved live E2E (review B6)                         |
| `THIRD_PARTY_NOTICES.md` (new)                                                                                          | Vendored-file provenance + MIT notice (review I9)                                                                    |
| Pi fork `packages/coding-agent/src/core/default-stream-fn.ts` (new) + `sdk.ts` wiring                                   | WS-P — **done**                                                                                                      |

## 10. Test plan

Update existing suites to the new architecture (config schema + migration; store-backed
discovery; registration parity + no-startup-fetch; payload hook/stream split; vendored schema
adapter; auth without `auth.json`; tools with ctx auth; identity modes + lazy device ID; header
scoping; project-trust sensitive keys; settings display). Delete `tests/datasource.test.ts` with
its tool (replace with a not-registered + notice-shown assertion).

New suites:

- `tests/stream-overlay.test.ts` (PR 1, from Appendix — characterization, asserts **current**
  behavior only, review I10): overlay hit on matching `api`; silent skip on mismatch (**no
  warning yet** — the startup warning is target behavior, asserted from PR 2); `stream()`
  reaches the overlay; no recursion. Overlay failure semantics are two distinct cases (review
  I11 — previously conflated): a **composition-time** failure restores the native provider; a
  **request-time** `streamSimple` exception propagates to the caller and does _not_ restore
  native — separate assertions for each.
- `tests/native-provider-parity.test.ts`: real `ModelRuntime` snapshot → register companion →
  deep parity → unregister → restoration.
- `tests/agent-fallback.test.ts`: canonical APIs everywhere; bare `Agent` without `streamFn`
  (against the WS-P fork) gets composed behavior; no global registry mutation; session-resume
  model reuse.
- `tests/credential-store.test.ts`: file / in-memory / instrumented custom stores × bearer + key;
  no fs access in the non-file cases.
- `tests/catalog-refresh.test.ts`: fresh/stale/allowNetwork:false/force/abort/timeout/malformed;
  model add/remove; merge preserves limits+prices+compat.
- `tests/provider-hooks.test.ts`: Kimi-only scoping via `event.model.provider` (both
  cross-provider bare-Agent directions, review B3), ordering with a second extension, payload
  replacement not mutation, header null suppression, throwing Kimi-scoped hook still yields a
  normalized wire payload (fail-closed overlay, review B4).
- `tests/compaction-normalization.test.ts` (review B4): compaction and branch-summary requests
  (session stream function, no hooks) carry every mandatory §4.4 normalization.
- `tests/error-contracts.test.ts` (review I11): concurrent 401s ⇒ exactly one Pi-owned refresh;
  cancellation while waiting for refresh; 401 response body drained/cancelled before retry;
  distinct handling of 401 / 402 / 403 / deterministic quota-429 / generic retryable 429 (only
  401 refreshes credentials); abort during upload ⇒ no cache write and no subsequent chat
  request.
- `tests/mode-transition.test.ts` (review I3): override→native, native→override, project-trust
  change, cwd/session change — each via unregister + fresh registration, no retained override
  fields (stale `models`/`baseUrl`/`refreshModels`).
- `tests/instance-isolation.test.ts`: two factories, interleaved requests, independent caches,
  reload one while the other streams.
- `tests/vendor-drift.test.ts`: manifest checksums + contract tests (schema normalizer, 64-char
  cap, reasoning-key dialect).
- `tests/image-pipeline.test.ts`: gate at all three layers; compression budgets; upload fallback
  path; threshold-after-compression.
- `tests/video-modality-canary.test.ts` (PR 2): a model whose `input` contains `"video"`
  behaves identically to an image-only model through Pi's list/read/serialize paths; fails CI
  when a future Pi version starts consuming unknown modalities.
- `tests/prompt-addendum.test.ts`: byte-identical prompt for non-matching models; append
  preserves base + other extensions; model switch drops addendum.
- `tests/upgrade-rollback.test.ts`: old sessions resolve under native mode; 0.6.x credential
  extras ignored; rollback to 0.6.x safe; migration notices shown once.
- Pi fork: WS-P tests **done** — `packages/coding-agent/test/default-stream-fn.test.ts` (12 cases, see WS-P as-built).
- Pi fork (PR 0.5, WS-Q) — **done**: capability-marker export; `event.model` threading (a bare
  Agent streaming a cross-provider model fires events with the request's model); forced-refresh
  rotation, already-rotated skip, concurrency, and cancellation against the real registry; OAuth
  error hardening with sentinel secrets asserted absent from every surfaced message across the
  cause chain; unscoped-ambiguity failure + disposal resolution (two WS-P tests reworked to the
  new contract).
- CI job (review I8): hermetic oracle regenerated twice; second run must be byte-clean.

## 11. Definition of done

- Default `KimiCode()` replaces nothing native: models, OAuth, API key, base URL all Pi's.
- No `kimi-*` API IDs; no global API registration; bare `Agent`/background agents on K3 get the
  full composed pipeline via the fork's default stream function.
- The WS-Q capability probe gates activation: on a Pi without the marker the package fails with
  an actionable error (D1 fork-only); all fork prerequisites (marker, `event.model`, forced
  refresh, OAuth error hardening, ambiguity policy) are landed and tested.
- Native metadata parity is exact (review I1 — no divergences; thinking-map precedence applies
  in `kimi-override` only; offline adds none); catalog failure cannot degrade the baseline; no
  native value hardcoded.
- `kimi-override` is explicit, keeps native auth, enables `deferredToolsMode:"kimi"`, and cannot
  pollute the shared model store.
- Override-mode wire payloads match the **hermetic** oracle fixtures for the whole corpus
  (metadata committed, CI double-regeneration clean), modulo the documented-divergence
  allowlist — which covers nonmandatory fields only.
- No package code touches `auth.json`; all auth flows through `getProviderAuth`; forced 401
  refresh happens exactly once under Pi's lock (WS-Q); 401/402/403 are auth-class with only 401
  refreshing credentials; quota-429 not retried.
- **Every** §4.4 No/Verify normalization is implemented and contract-tested — none waived as a
  documented divergence (review I13); compaction and branch-summary paths carry them all (B4).
- `[services]` schema shipped with per-service `authRef` semantics; no raw service key ever
  persisted in home or project config (review I4).
- D5 identity truth table shipped (mode × request class × header) and the README privacy table
  is generated from it (review I12).
- Image pipeline: closed-set gate provably blocks poisoning on every path incl. compaction;
  compression honors upstream budgets; `ms://` upload on by default with a single documented
  failure behavior.
- `kimi_datasource` deleted; official MCP plugin documented; one-time migration notice.
- State is per-factory; identity is mode-gated and lazy; project trust covers every sensitive
  key; `prompt_cache_key` not injected.
- Vendored files byte-match upstream at the manifest pin (no injected headers; shims and
  adapters live beside); `THIRD_PARTY_NOTICES.md` ships provenance + MIT; `check:vendor` detects
  drift; `docs/upstream-interfaces.md` complete; no LLM SDK dependency (codecs excepted).
- Any default-enabled K3 addendum links to its A/B evidence.
- WS-I documentation (fork requirement, privacy table, service auth, MCP plugin login,
  migration/rollback, `x-trace-id` surfacing) ships before the release PR.
- CI green against the fork build at the pinned SHA including tarball smoke; 0.7.0 is published
  only by the final release PR, gated on exact-tag CI, packed-install smoke, the fork leg,
  approved live E2E, and bidirectional upgrade/rollback tests (review B6); Q1 fixture committed
  and D3 updated to match it; the video-modality canary passes in CI.

## Appendix: composer verification harness

Produced the §4.2 results; no network, no credentials. Port to `tests/stream-overlay.test.ts`
in PR 1 against installed Pi packages.

```js
const PI = "<path-to-pi>/packages";
const { composeModelProvider } = await import(`${PI}/coding-agent/dist/core/provider-composer.js`);
const { kimiCodingProvider } = await import(`${PI}/ai/dist/providers/kimi-coding.js`);

const base = kimiCodingProvider();
const shape = (m) => ({
  id: m.id,
  api: m.api,
  ctx: m.contextWindow,
  max: m.maxTokens,
  compat: JSON.stringify(m.compat),
  tlm: !!m.thinkingLevelMap,
  ua: m.headers?.["User-Agent"],
});
const native = base.getModels().map(shape);

let overlayCalls = 0;
const extension = {
  api: "anthropic-messages",
  streamSimple: () => {
    overlayCalls++;
    return (async function* () {})();
  },
};
const cfg = { getProvider: () => undefined };
const composed = composeModelProvider("kimi-coding", base, cfg, extension);

// 1. Model parity, 2. auth inheritance, 3. absent native refreshModels.
console.log(JSON.stringify(native) === JSON.stringify(composed.getModels().map(shape)));
console.log(!!composed.auth.apiKey, !!composed.auth.oauth, composed.auth.oauth?.name);
console.log(typeof base.refreshModels); // "undefined"

// 4. stream() also routes into the overlay, 5. api mismatch skips it silently.
const k3 = composed.getModels().find((m) => m.id === "k3");
for await (const _ of composed.stream(k3, { messages: [] }, {})) {
}
console.log("stream() hit overlay:", overlayCalls === 1);

const mismatch = composeModelProvider("kimi-coding", base, cfg, {
  api: "openai-completions",
  streamSimple: () => {
    overlayCalls++;
    return (async function* () {})();
  },
});
for await (const _ of mismatch.stream(k3, { messages: [] }, {})) {
}
console.log("mismatch silently skipped overlay:", overlayCalls === 1);
```