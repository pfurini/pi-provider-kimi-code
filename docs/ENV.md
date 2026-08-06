# Environment Variables

Read set audited against `src/**/*.ts` + `index.ts` at plan PR 9 (`grep -rnE "process\.env"`).
Every variable below has a live read site; nothing here is a key the extension merely used to
read. Two 0.6.9 variables were removed because nothing reads them anymore:
`KIMI_CODE_PROTOCOL` (replaced by the `provider.mode` config key — see
[docs/programmatic-usage.md](programmatic-usage.md)) and `KIMI_MODEL_NAME` /
`KIMI_MODEL_MAX_CONTEXT_SIZE` (the global context/output override was removed, plan PR 7).

## Authentication

| Variable         | Description                                                                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_API_KEY`   | Static API key. Read by Pi core directly for `/login`-alternative auth, and by this package's file-upload/tool paths when Pi hands it a resolved key.                                                                              |
| `KIMI_CODE_HOME` | Home directory for this package's own on-disk state: the device-id file (`$KIMI_CODE_HOME/device_id`, `src/constants.ts`) and the read-only upstream `kimi-code` CLI credential lookup (`src/kimi-cli-credentials.ts`). Default: `~/.kimi-code`. |
| `KIMI_SHARE_DIR` | Legacy fallback directory for the same read-only `kimi-code` CLI credential lookup (`<dir>/credentials/kimi-code.json`). Default: `~/.kimi`. **Note:** that lookup module is not currently wired into the runtime auth path — see [Per-purpose credential requirements](#per-purpose-credential-requirements) below and `docs/architecture.md`'s Auth section. |

## Endpoint

| Variable                   | Description                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_CODE_BASE_URL`       | Override the API base URL this package's own request paths target (`kimi-override` registration, catalog discovery, usage, uploads, Moonshot tools). Native mode never reads this — it reuses Pi's own `kimi-coding` provider's base URL untouched. |
| `KIMI_BASE_URL`            | Alias for `KIMI_CODE_BASE_URL`, for compatibility with upstream `kimi-code`. `KIMI_CODE_BASE_URL` wins if both are set.                                                                                                        |
| `KIMI_CODE_OAUTH_HOST`     | Read by `getOAuthHost()` (`src/constants.ts`), but that function is not called anywhere in the current runtime path — this variable has **no observable effect today**. It is a leftover from the OAuth device-code flow retired in plan PR 3 (D4); Pi's own `/login kimi-coding` owns OAuth end to end now and does not read this package's env vars for its host. Kept documented (not silently dropped) since it may still be read by a future consumer; do not rely on it. |
| `KIMI_OAUTH_HOST`          | Same as `KIMI_CODE_OAUTH_HOST` above — read, but currently unreferenced.                                                                                                                                                          |
| `KIMI_CODE_CUSTOM_HEADERS` | Newline-separated `Name: Value` headers added to model, file, usage, search, and fetch requests, in **every** identity mode, at the lowest precedence. Identity, authorization, and content-negotiation names are reserved and ignored here — see [Service `authRef` semantics](#service-authref-semantics) and `docs/identity-truth-table.md`. |

There is no protocol-selection env var. The wire transport is chosen by the `provider.mode`
config key (`native` default | `kimi-override`), never an environment variable — see
[docs/programmatic-usage.md](programmatic-usage.md).

## Uploads

| Variable                           | Description                                                                                                                                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_CODE_UPLOAD_THRESHOLD_BYTES` | Minimum image size (bytes) before uploading to Kimi's `/v1/files` endpoint as an `ms://` reference instead of inlining base64. Default: `1048576` (1 MB).  |
| `KIMI_IMAGE_MAX_EDGE_PX`           | Longest-edge ceiling (pixels) for the image compression ladder. Oversized images are downsampled to fit before the upload threshold applies. Maps to `image.max_edge_px`. Default: `2000`. |

## Model overrides

These mirror the same-name environment variables in upstream `kimi-code`. Applied after
server-side catalog discovery, so a user-provided override always wins over `/v1/models`
metadata.

| Variable                     | Description                                                                                                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_MODEL_CAPABILITIES`     | Comma-separated capability flags. Recognized tokens: `thinking`, `always_thinking`, `image_in`. Either `thinking` or `always_thinking` sets `model.reasoning = true` — the two tokens are currently equivalent at this env layer; there is no separate "forced-on, non-toggleable" behavior here (that distinction is catalog-driven, via a model's `supportsThinkingType: "only"`, not env-driven). `image_in` adds `image` to the model's input modalities; its absence restricts input to `text` only. Unrecognized tokens are ignored. Example: `thinking,image_in`. |

There is no context-window or wire-model-id override env var. `KIMI_MODEL_NAME` and
`KIMI_MODEL_MAX_CONTEXT_SIZE` were removed (plan PR 7, `c15f957`) along with the rest of the
global context/output override — per-model context and output limits now always come from the
native Pi baseline or, in `kimi-override` mode, from the live catalog (`docs/architecture.md`
"Models").

## Generation overrides

| Variable                           | Description                                                                                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_MODEL_TEMPERATURE`           | Force temperature on outbound requests. K2.7 Code only accepts `1`; other values are silently stripped.                                                                                                                             |
| `KIMI_MODEL_TOP_P`                 | Force top-p on outbound requests. K2.7 Code only accepts `0.95`; other values are silently stripped.                                                                                                                                |
| `KIMI_MODEL_MAX_COMPLETION_TOKENS` | Cap max completion tokens on outbound requests without increasing Pi's remaining-context limit.                                                                                                                                     |
| `KIMI_MODEL_THINKING_KEEP`         | When thinking is enabled, forwarded verbatim as top-level `thinking.keep`. Moonshot-specific switch for preserving thinking content across turns (e.g. `"all"`). Has no effect when reasoning is off. Mirrors upstream `kimi-code`. |

## Diagnostics

| Variable          | Description                                                                        |
| ------------------ | ----------------------------------------------------------------------------------- |
| `KIMI_CODE_DEBUG` | Set to `1` to print provider-side debug logs (request metadata, file upload logs). |

## pi-core variables honored by this extension

| Variable             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_CACHE_RETENTION` | Pi-core prompt-cache knob. When set to `none`, `normalizeKimiPayload` skips its `prompt_cache_key` pass-through step entirely (it only ever forwards a key the caller already set — this package does not auto-inject one from `sessionId`, plan PR 5). Any other value (unset / `short` / `long`) leaves that pass-through active. See [docs/caching.md](caching.md) for what actually drives Kimi's cache hit rate (prompt-prefix content, not this key). |

## Per-purpose credential requirements

This package never reads `auth.json` directly — every credential resolves through Pi's
`ModelRegistry.getProviderAuth`, purpose-scoped (`src/auth.ts`):

| Purpose             | Used by                    | Requirement                                                                                                          |
| --------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `chat-upload`       | file uploads                | bearer or `KIMI_API_KEY` — either works                                                                             |
| `usage`             | quota / Extra Usage snapshot | whatever the endpoint supports — bearer or `KIMI_API_KEY`                                                            |
| `subscription-tool` | `moonshot_search` / `moonshot_fetch` | **bearer required.** A stored `KIMI_API_KEY`-only credential throws an actionable "Kimi tools require an OAuth subscription... sign in with /login kimi-coding" error instead of forwarding a request the server will reject. |

`KIMI_API_KEY` therefore covers chat, uploads, and the usage snapshot, but **not** the Moonshot
subscription tools — those need an OAuth login via `/login kimi-coding`.

## Service `authRef` semantics

The `[services]` config key (`services.search` / `services.fetch`, plan PR 7 `862db0d`) lets a
tool point at a different `baseUrl` and/or credential than the package default:

```json
{
  "services": {
    "search": { "baseUrl": "https://proxy.example.com/v1", "authRef": "env:SEARCH_PROXY_KEY" }
  }
}
```

`authRef` is always a **reference**, never a raw secret persisted in home/project config
(review I4 — `validateServicesConfig` rejects an `apiKey`/`key` field outright). Two forms:

- **`env:VAR`** — read the token from `process.env.VAR` at call time. Not provider-refreshable: a
  401 on this path is an actionable error naming the missing/rejected variable, never a forced
  retry.
- **A named Pi credential** — resolved via `registry.getProviderAuth(authRef)` (the same nested
  `AuthResult` shape as the default `subscription-tool` path). Also not provider-refreshable from
  inside this package.

Omitting `authRef` (the default) resolves through the normal `subscription-tool` OAuth-bearer
path described above. `src/tools/common.ts` `resolveToolAuth` is the single resolution site for
all three forms.
