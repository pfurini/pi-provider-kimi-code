# Pi extension for Kimi Code

[![npm](https://img.shields.io/npm/v/pi-provider-kimi-code)](https://www.npmjs.com/package/pi-provider-kimi-code)
[![license](https://img.shields.io/npm/l/pi-provider-kimi-code)](./LICENSE)

> **Kimi Code companion extension for Pi — bring K3, K2.7 Code, and HighSpeed models into Pi with your
> Kimi Code Plan.** Pi ships a built-in `kimi-coding` provider that owns the LLM layer end to end: model
> discovery, OAuth login, the base URL, and the wire request. This extension replaces none of that. By
> default it adds a thin middleware layer on top — request normalization, identity headers, file uploads,
> and Kimi-native tools — while Pi's own provider keeps owning models, auth, and the base URL. An explicit
> opt-in (`provider.mode: "kimi-override"`) switches the wire transport to match the official `kimi-code`
> CLI byte-for-byte, for people who need official-client parity.

> **Fork requirement.** This package only runs under the Pi fork build that carries the full
> WS-P/WS-Q capability marker set. On a published/stock Pi build, activation fails fast with an
> actionable error naming the missing markers — see [Fork requirement](#fork-requirement) below.

## Why this exists

Pi's built-in `kimi-coding` provider covers the LLM: model catalog, adaptive thinking, and native
OAuth sign-in via `/login`. This extension is a **companion**, not a replacement — it adds the
parts of the Kimi Code surface that Pi's built-in provider does not cover:

- **Send files the Kimi way.** Large inline images go through Kimi's Files API and become `ms://`
  references instead of huge base64 payloads.
- **Use Kimi-native tools.** `moonshot_search` and `moonshot_fetch` are opt-in tools that call
  Moonshot's server-side services. (Kimi's datasource APIs — stocks/finance, macro data, corporate
  registries, papers, legal data — now ship as the official Kimi datasource **MCP plugin**, not a
  tool this package registers; see [Datasource tool](#datasource-tool).)
- **Keep Pi's other tools working.** Moonshot's API rejects tool schemas over 15 KB — a limit that
  Pi's extension ecosystem regularly hits ([#16](https://github.com/Leechael/pi-provider-kimi-code/issues/16),
  [#21](https://github.com/Leechael/pi-provider-kimi-code/issues/21)). This extension deduplicates
  schemas with `$ref`/`$defs` before sending, so subagents and other extensions don't break.
- **Add Kimi's request identity, deliberately.** An identity mode
  (`provider.identityHeaders`) controls which User-Agent / `X-Msh-*` headers go out; see
  [Privacy / identity headers](#privacy--identity-headers).
- **Opt into official-client wire parity.** `provider.mode: "kimi-override"` switches the wire
  transport to the same `openai-completions` shape at `/coding/v1` the official CLI uses, while
  still reusing Pi's own native OAuth/API-key auth. Off by default — see
  [When kimi-override applies](#when-kimi-override-applies).
- **Embed in your own build.** The `KimiCode()` factory ships Kimi Code support inside a custom Pi
  agent with programmatic config overrides — no file-based extension path needed.

## Fork requirement

Pi support is **fork-only** (design decision D1): this package requires the Pi fork build that
exports the `piForkCapabilities` marker set. The declared peer range is a formality — because the
fork self-reports the same version as the merged-upstream Pi release, semver alone cannot tell them
apart. The real gate is structural: `assertKimiForkCapabilities` (`src/fork-capabilities.ts`) runs
at the top of both the `KimiCode()` and `KimiTools()` factories, before any registration, and
requires every WS-P/WS-Q marker this package's code depends on:

| Marker | What breaks without it |
| --- | --- |
| `composed-default-stream-fn` | Bare-Agent / background-agent traffic bypasses every middleware layer (auth, headers, payload normalization) |
| `provider-event-model` | Provider hooks key off the session's selected model instead of the request's, mis-scoping cross-provider |
| `force-oauth-refresh` | 401 recovery never rotates the token; every stale-token request surfaces as login-required |
| `kimi-oauth-error-hardening` | OAuth errors may echo response bodies carrying live token material |
| `unscoped-bare-agent-ambiguity` | Ambiguous bare-Agent dispatch silently routes through whichever session is newest |

On a published/stock Pi build (no `piForkCapabilities`, or a set missing any marker), activation
throws an actionable error naming the missing markers instead of silently degrading — every
degradation above is invisible at runtime. See `tests/agent-fallback.test.ts` for the
activation-gate coverage and `tests/kimi-tools.test.ts` for the `KimiTools()` gate.

## Install

From npm:

```bash
pi install npm:pi-provider-kimi-code
```

Or load a local checkout without installing:

```bash
pi -e /path/to/pi-provider-kimi-code
```

### Install from GitHub Release tarball

If you prefer not to use npm, download the tarball from the [latest release](https://github.com/Leechael/pi-provider-kimi-code/releases/latest), extract it, and install from the local path:

```bash
curl -L https://github.com/Leechael/pi-provider-kimi-code/releases/latest/download/pi-provider-kimi-code.tar.gz | tar -xz -C /tmp
pi install /tmp/pi-provider-kimi-code
```

### Programmatic usage

Use `KimiCode()` to embed Kimi Code as a companion extension inside a custom Pi build:

```typescript
import { main } from "@earendil-works/pi-coding-agent";
import { KimiCode } from "pi-provider-kimi-code";

main(process.argv.slice(2), {
  extensionFactories: [KimiCode({ provider: { mode: "kimi-override" } })],
});
```

`KimiCode()` with no arguments installs the native companion overlay only — the default, and the
same behavior as the file-based extension. Pass a `KimiCodeConfigPatch` to override defaults
(provider mode, upload threshold, tools, model generation parameters). See
[docs/programmatic-usage.md](docs/programmatic-usage.md) for the full API, including `KimiTools()`
for tools-and-settings-only embedding.

## Authentication

Pi's built-in `kimi-coding` provider owns OAuth login (`/login kimi-coding`) and the `KIMI_API_KEY`
static-key fallback end to end — this package never registers its own OAuth flow or reads/writes
Pi's `auth.json`. Every credential read in this package's request path goes through Pi's
`ModelRegistry.getProviderAuth`, purpose-scoped (`chat-upload`, `usage`, `subscription-tool`); see
[docs/ENV.md](docs/ENV.md) for the per-purpose requirements. Around that native auth, this
extension adds:

- **A forced-refresh path on 401.** Exactly one OAuth refresh per rejected token, coordinated
  through Pi's own credential-store lock — this package never manages refresh concurrency itself.
- **Read-only parsing of the upstream `kimi-code` CLI's own credential file**
  (`~/.kimi-code/credentials/kimi-code.json`, override the home directory with `KIMI_CODE_HOME`;
  legacy `~/.kimi/credentials/kimi-code.json` under `KIMI_SHARE_DIR` also checked). This module
  (`src/kimi-cli-credentials.ts`) makes no writes and holds no lock, and is **not currently wired
  into the runtime auth path** — it exists for a future fork-side "import an existing `kimi-code`
  login" command. Today, `/login kimi-coding` or `KIMI_API_KEY` are the only active credential
  sources.

`KIMI_API_KEY` continues to work as Pi's own static-key fallback:

```bash
KIMI_API_KEY=sk-... pi
```

## Models

Pi's built-in `kimi-coding` provider owns model discovery, the catalog, context windows, and
reasoning/thinking capability data. In the **default (`native`) mode**, this package registers only
a minimal overlay (`{api, streamSimple}`) on top of that provider — it never registers its own
`models` list, `oauth`, or `apiKey`, so native model metadata is exactly Pi's own, untouched.

### When kimi-override applies

`provider.mode: "kimi-override"` is an **explicit, deliberate opt-in** — never inferred from any
other setting (design decision D3). Set it in home/project config or programmatically
(`KimiCode({ provider: { mode: "kimi-override" } })`) to switch the wire transport to
`openai-completions` at `/coding/v1` with `deferredToolsMode: "kimi"`, matching the official
`kimi-code` CLI's own request shape byte-for-byte. Native OAuth/API-key auth is reused unchanged in
both modes — `kimi-override` never registers its own `oauth` or `apiKey` either. Choose
`kimi-override` when your workflow depends on official-client wire parity (deferred tool
declarations mid-conversation, `reasoning_content`/`reasoning` dialect echo, etc.); otherwise the
`native` default is the parity baseline and the easiest to uninstall cleanly.

> **Server limitation — deferred tools are K3-only (observed 2026-08-06).** `deferredToolsMode:
> "kimi"` is set on every override model, but the server accepts mid-conversation
> `messages[].tools` declarations on `k3`/`k3-256k` only: both K2.7 models
> (`kimi-for-coding`, `kimi-for-coding-highspeed`) reject any request carrying them with
> `400 invalid_request_error: tokenization failed`. This is a server-side capability gap, not a
> package behavior — the official `kimi-code` client sends the same shape and hits the same wall,
> so the flag stays on for wire parity. A K2.7 session only trips it if tools are added
> mid-conversation; K3 (this package's reliability bar) is unaffected. Two further wire rules the
> live probe pinned: the declarations must ride on a **system-role** message, and their names must
> not duplicate a request-level tool (`400 duplicate tool name`). See
> `tests/live-e2e.test.ts` ("deferred tools via messages[].tools").

### Bare-Agent and background-agent traffic

A bare `Agent` constructed with no explicit `streamFn` — background agents, subagents, anything
that does not go through a live Pi session — falls back to the fork's composed default stream
function (WS-P). Once this package's `KimiCode()` factory has installed the overlay against a
`ModelRegistry`, that composed default already carries every package middleware layer: native
OAuth, identity headers, payload normalization. There is no separate global provider registration
to fall further back to, so `No API provider registered` is unreachable for a model this package
serves. See `tests/agent-fallback.test.ts` ("bare Agent without streamFn gets composed behavior").

## Optional tools

Kimi Code has server-side capabilities that this extension exposes as opt-in tools. All tools are
off by default. Enable them individually through `/kimi-settings` or JSON config.

Inside Pi, run:

```text
/kimi-settings
```

That command shows the resolved provider mode, identity mode, auth source, catalog source
(live/cached/native), your Kimi quota and Extra Usage balance, and lets you edit the home or
project config. Changes apply to the active session tool set.

### Available tools

| Tool              | Description                                    |
| ----------------- | ----------------------------------------------- |
| `moonshot_search` | Web search through Kimi's Moonshot service     |
| `moonshot_fetch`  | Web page fetch through Kimi's Moonshot service |

### Example config

```json
{
  "provider": { "mode": "native", "identityHeaders": "native" },
  "uploads": { "thresholdBytes": 1048576 },
  "image": { "max_edge_px": 2000 },
  "tools": {
    "moonshot_search": { "enabled": true, "default_collapsed": true },
    "moonshot_fetch": { "enabled": true, "default_collapsed": true }
  }
}
```

Config files are JSON:

- Home: `~/.pi/providers/kimi-coding/config.json`
- Project override: `<cwd>/.pi/providers/kimi-coding/config.json`

Project config overrides home config with a deep merge. Missing files or missing keys mean all
tools stay off. A project config cannot set `provider.mode`, `provider.identityHeaders`, or any
`services.*` endpoint/auth override before the project is trusted.

### Datasource tool

The built-in `kimi_datasource` tool has been removed. Kimi's datasource APIs now ship as the
official Kimi datasource **MCP plugin** — install it through Pi's MCP plugin support instead of
this extension. That plugin reads its own credentials from
`~/.kimi-code/credentials/*.json` and requires **logging in through Kimi Code separately**; it does
not consume Pi's `getProviderAuth` and is not affected by `/login kimi-coding`. A config still
carrying a `tools.kimi_datasource` key loads fine: the key is ignored with a one-time console
notice pointing here.

### Common notes

`moonshot_search` / `moonshot_fetch` default to the same OAuth subscription bearer this package
resolves for chat — a stored API key alone is not accepted for these tools (the server rejects it),
so `KIMI_API_KEY`-only setups get an actionable "sign in with /login kimi-coding" error instead of a
silent failure. Per-service `[services]` config (`services.search` / `services.fetch`) can point a
tool at a different `baseUrl` and/or `authRef`; see [docs/ENV.md](docs/ENV.md) for the `authRef`
semantics.

`default_collapsed` controls only the TUI preview. The full tool result still goes to the model;
set it to `false` if you want previews expanded by default.

If you already use another search or fetch tool, pick one path for a session. Overlapping tools can
make the model choose the wrong one.

## Common knobs

Most users do not need environment variables. Two are worth knowing:

- `KIMI_API_KEY` — static API key for CI or key-based access (Pi core reads this directly).
- `KIMI_CODE_HOME` — override where this package looks for the `kimi-code` CLI's own credential
  and device-id files. Default: `~/.kimi-code`.

Provider mode, identity mode, tools, and upload threshold are all configurable through
`/kimi-settings` or JSON config files.

The full env list, including base URL overrides, upload tuning, debug logs, and generation
overrides, lives in [docs/ENV.md](docs/ENV.md).

## Privacy / identity headers

`provider.identityHeaders` (`native` default | `minimal` | `kimi-code-compatible`, see
[docs/identity-truth-table.md](docs/identity-truth-table.md)) controls which request identity
this extension sends on the model-chat request. This table is generated from the D5 identity
table in `src/identity-modes.ts` — regenerate it with
`node scripts/generate-privacy-table.ts --write` after touching that module, and
`node --test tests/privacy-table.test.ts` guards against drift.

<!-- BEGIN:privacy-table -->
| mode | User-Agent (chat) | X-Msh-* identity set sent? | device_id file touched? | custom-header precedence |
| --- | --- | --- | --- | --- |
| `native` | none (defer to model/provider) | no | no | lowest, reserved-filtered |
| `minimal` | pi-provider-kimi-code/<P> | no | no | lowest, reserved-filtered |
| `kimi-code-compatible` | kimi-code-cli/<V> | yes | yes | lowest, reserved-filtered |

`<P>` = `PROVIDER_VERSION`, `<V>` = `KIMI_UPSTREAM_VERSION` (`src/constants.ts`). This table covers the `chat` request class only — the five non-chat classes (catalog/uploads/usage/search/fetch) and the per-header breakdown live in [docs/identity-truth-table.md](docs/identity-truth-table.md).

**Live-verified (2026-08-06):** all three modes were accepted by the live Kimi server (`/coding/v1` chat, catalog, usage, and search all returned 200), including an unknown User-Agent product and an unknown `X-Msh-Platform` token — the server gates on the bearer, not on client identity. See docs/identity-truth-table.md "Live-probe status".
<!-- END:privacy-table -->

## Migration & rollback

### Upgrading from 0.6.x to 0.7.0 (breaking)

0.7.0 replaced the replacement-provider design (a `protocol` config key, a single-file
extension, its own OAuth device-code flow) with the companion design this document describes.
The extension never rewrites your config files; each of the following is handled automatically
the next time it loads one:

- **No `provider.mode` in your config.** Defaults to `native` — the parity baseline. If you
  relied on the old default OpenAI-compatible transport, set `provider.mode: "kimi-override"`
  explicitly to keep the equivalent wire shape.
- **A config file still carrying the legacy `protocol` key.** Loads fine; the key is ignored and a
  one-time console notice points at `provider.mode: "kimi-override"` as the replacement
  (`LEGACY_PROTOCOL_MIGRATION_MESSAGE`, `src/config.ts`).
- **A programmatic `KimiCode({ protocol: ... })` call.** Throws a `ConfigError` with the same
  migration message — a code change is under your direct control, so this is a hard error rather
  than a deferred warning.
- **A config file still carrying `tools.kimi_datasource`.** Loads fine; the key is ignored and a
  one-time notice points at the official Kimi datasource MCP plugin (see [Datasource
  tool](#datasource-tool)).
- **Existing sessions.** A session persisted under 0.6.x resolves its model by `(provider, id)`
  against the live registry on reload — the fork re-resolves the canonical `api` from the current
  registration, so an old session referencing a 0.6.x custom `api` id still loads correctly under
  native mode.
- **Image handling.** An unsupported inline image format is now refused up front with an
  actionable notice, instead of silently poisoning the session later in the conversation.
  Oversized images are compressed to fit under `KIMI_IMAGE_MAX_EDGE_PX` before the upload
  threshold applies (previously: upload threshold only, no compression).

### Rolling back from 0.7.0 to 0.6.x

**Pi-owned shared state is safe to roll back.** 0.7.0 never persists `kimi-override`-transport
model data into Pi's shared model store — only native-shaped models are ever written
(`isCompatibleStoredModel`, `src/catalog.ts`), and 0.7.0 no longer writes catalog extras into
credentials at all (that data now lives in the Pi model store, WS-C). So a downgraded 0.6.x reads
back clean native-shaped models and unmodified credentials; nothing 0.7.0 wrote will confuse it.

**This extension's own `config.json` loads under 0.6.9, minus the 0.7.0-only keys.** 0.6.9's
config loader merges the file over its own built-in defaults and validates only the keys it
knows, so a 0.7.0 config file loads as-is: 0.7.0-only keys (`provider`, `services`, `image`,
`prompts`) are silently dropped, and the wire transport falls back to 0.6.9's own `protocol`
default (`"openai"`) unless the file still carries a pre-upgrade `protocol` value. Keys both
versions share (`uploads`, `tools`, `model`) keep working. The practical consequence: a
`provider.mode` / `provider.identityHeaders` / `services.*` setup is simply inert under 0.6.9 —
if you had customized the old transport, re-add an explicit `protocol` key for the rollback
rather than expecting the 0.7.0 keys to carry over.

## Notes

### Kimi Code vs Pi

`kimi-code` is Moonshot's official terminal agent. Pi is the harness you adapt to your own
workflow. Pi's built-in `kimi-coding` provider owns the LLM end to end; this companion extension
adds the rest of the Kimi Code surface — shared credential state, uploads, identity, tools, and the
optional official-transport parity mode — around it.

### Cache behavior

Kimi's cache is content-based and keyed purely by prompt prefix. This package does not inject
`prompt_cache_key`; Anthropic `cache_control` markers and device-id headers are also ignored by
Kimi's cache. Cache benefits accrue within a session, not across cold starts. See
[docs/caching.md](docs/caching.md) for measured behavior.

### Is this affiliated with Moonshot AI?

No. This is an independent extension.

## Troubleshooting

### `pi` reports `fetch failed` even though `curl` works

Pi uses Node's `fetch` / undici stack, which handles `http_proxy` / `https_proxy` / `all_proxy`
differently from `curl`. Check the proxy variables in the Pi process's environment.
`scripts/test_e2e.sh` prints the effective proxy settings for debugging.

### "Access denied" or subscription errors after a successful login

Your Moonshot account needs an active Kimi Code Plan. If the same account works in `kimi-code`,
re-run `/login kimi-coding` to refresh credentials.

### Where does the `x-trace-id` response header go for support?

The extension captures the response `x-trace-id` header off the streaming path into internal
state (`state.lastTraceId`, `src/stream.ts`), for troubleshooting correlation with Moonshot
support. As of this release **it is not yet surfaced anywhere user-visible** — no `/kimi-settings`
line, no log line, even with `KIMI_CODE_DEBUG=1` (that flag only covers payload/upload debug logs,
`src/payload.ts`). Until a surface ships, there is no way to read a specific request's trace id
from the running extension; correlate by request timestamp if Moonshot support asks for one.

### Tools do not show up or return errors

Run `/kimi-settings` and check whether the tool is enabled in the home or project config. All
tools require OAuth login; `KIMI_API_KEY` is not enough (see [Common notes](#common-notes)).
Subscription or whitelist errors come from the upstream Moonshot service.

### Large images fail with a payload error

This extension uploads images over `KIMI_CODE_UPLOAD_THRESHOLD_BYTES` (default 1 MB) to Kimi's
Files API and references them as `ms://`. An unsupported image format is now refused up front with
an actionable notice, rather than silently poisoning the session later. Oversized images are
compressed to fit under `KIMI_IMAGE_MAX_EDGE_PX` before the upload threshold applies. Set
`KIMI_CODE_DEBUG=1` to see upload decisions in the provider logs.

### Prompt cache never seems to hit

Cache benefits accrue within a single session. If `cache_read_input_tokens` (Anthropic) or
`cached_tokens` (OpenAI) stays at `0`, something in the prompt is varying between turns — a
changed system prompt, tool set, `ms://` reference, or timestamp. See
[docs/caching.md](docs/caching.md) for the full list of invalidation causes and measurement
scripts.

## References

- Pi: [earendil-works/pi](https://github.com/earendil-works/pi)
- Environment variables: [docs/ENV.md](docs/ENV.md)
- Programmatic usage: [docs/programmatic-usage.md](docs/programmatic-usage.md)
- Testing guide: [docs/TESTING.md](docs/TESTING.md)
- Cache behavior: [docs/caching.md](docs/caching.md)
- Architecture notes: [docs/architecture.md](docs/architecture.md)
- Identity truth table: [docs/identity-truth-table.md](docs/identity-truth-table.md)

## License

MIT
