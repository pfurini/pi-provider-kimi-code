# Programmatic Usage

Use `KimiCode()` to embed the Kimi Code companion extension inside a custom Pi build. This is the
recommended way to integrate when you are building your own Pi-based agent and want to ship it
with pre-set defaults.

## Quick start

```typescript
import { main } from "@earendil-works/pi-coding-agent";
import { KimiCode } from "pi-provider-kimi-code";

main(process.argv.slice(2), {
  extensionFactories: [
    KimiCode({
      provider: { mode: "native" },
      tools: {
        moonshot_search: { enabled: true, default_collapsed: false },
        moonshot_fetch: { enabled: true, default_collapsed: true },
      },
      uploads: { thresholdBytes: 2 * 1024 * 1024 },
    }),
  ],
});
```

That's it. The factory returns an `ExtensionFactory` — the same type Pi expects in its
`extensionFactories` array. No file-based extension path needed.

## Zero-arg form

`KimiCode()` with no arguments behaves identically to the file-based extension (loads config from
`~/.pi/`, project `.pi/`, and env vars), installing the native companion overlay by default:

```typescript
extensionFactories: [KimiCode()];
```

This is what the package's `export default` does internally.

## What `overrides` controls

The argument is a `KimiCodeConfigPatch` — a deep-partial overlay applied **after** all other
config layers. Priority order (lowest to highest):

1. Built-in defaults
2. Home config (`~/.pi/providers/kimi-coding/config.json`)
3. Project config (`<cwd>/.pi/providers/kimi-coding/config.json`)
4. Environment variables (`KIMI_CODE_UPLOAD_THRESHOLD_BYTES`, `KIMI_MODEL_TEMPERATURE`, etc. —
   see [docs/ENV.md](ENV.md); there is no protocol/mode env var)
5. **`overrides` parameter (highest priority)**

Users can still override your defaults through config files or env vars only if you don't pass
that key in `overrides`. If you set `provider: { mode: "kimi-override" }` in overrides, it wins
over any `provider.mode` a home/project config file sets.

### Patch shape

```typescript
KimiCode({
  // Provider transport: "native" (default, reuses Pi's own kimi-coding
  // provider untouched) or "kimi-override" (explicit opt-in — clones native
  // models onto the openai-completions transport at /coding/v1, matching the
  // official kimi-code CLI's wire shape). Never inferred (design decision D3).
  provider: { mode: "kimi-override" },

  // Identity mode: "native" (default) | "minimal" | "kimi-code-compatible".
  // Controls which User-Agent / X-Msh-* headers go out — see the README
  // privacy table and docs/identity-truth-table.md.
  // provider: { identityHeaders: "native" },

  // File upload threshold in bytes.
  uploads: { thresholdBytes: 2 * 1024 * 1024 },

  // Longest-edge ceiling (px) for the image compression ladder.
  image: { max_edge_px: 2000 },

  // Per-tool enable and collapse defaults (all optional, omitted tools keep
  // their config-file / default value).
  tools: {
    moonshot_search: { enabled: true, default_collapsed: false },
    moonshot_fetch: { enabled: true, default_collapsed: true },
  },

  // Per-service baseUrl/authRef override for the Moonshot tools (plan PR 7).
  // authRef is a reference only ("env:VAR" or a named Pi credential) — never
  // a raw key. See docs/ENV.md "Service authRef semantics".
  // services: { search: { authRef: "env:SEARCH_API_KEY" } },

  // Model generation parameters (rarely needed — server-side discovery
  // handles context window / max tokens; there is no override for either
  // here, plan PR 7 removed the global context/output override).
  model: {
    // Note: K2.7 Code only accepts temperature=1 and top_p=0.95;
    // other values are silently stripped by the payload guard.
    generation: { maxCompletionTokens: 16384 },
  },
});
```

All fields are optional. Only the keys you provide are merged; the rest come from the normal
config chain. A programmatic `protocol` key (the pre-0.7.0 shape) throws a `ConfigError` naming
`provider.mode` as the replacement — see [Migration](../README.md#migration--rollback).

## Combining with other extensions

`extensionFactories` is an array. Mix `KimiCode()` with other inline or file-loaded extensions:

```typescript
import { KimiCode } from "pi-provider-kimi-code";
import { myCustomExtension } from "./my-extension";

main(process.argv.slice(2), {
  extensionFactories: [KimiCode({ provider: { mode: "kimi-override" } }), myCustomExtension()],
});
```

File-based extensions (`pi -e /path/to/extension`) and inline factories coexist. Pi deduplicates
by extension path, and inline factories get synthetic paths like `<inline:1>`, `<inline:2>`, so
there is no collision risk.

## Factory isolation

Every `KimiCode()` call constructs its own `KimiRuntimeState` (WS-F) — resolved config, upload
cache, tool-schema cache, native-model snapshot, reasoning-key dialect, and catalog source are all
instance-owned, never a module global. Two factories built with different `cwd`, `provider.mode`,
upload threshold, or identity mode in the same process do not leak request behavior into one
another, and reloading one does not disturb a stream already bound to the other. See
`tests/instance-isolation.test.ts` for the isolation coverage.

## Runtime behavior

Everything that works with the file-based extension also works with `KimiCode()`:

- `/login kimi-coding` and `KIMI_API_KEY` authentication (owned by Pi core, unaffected by this
  package's mode)
- `/kimi-settings` interactive config editor (changes go to home/project JSON files, not
  `overrides`)
- Live model metadata discovery, when `provider.mode` is `kimi-override`
- File uploads via Kimi's Files API
- Reasoning level mapping

The only difference is that the `overrides` parameter sits at the top of the config stack, so your
programmatic defaults take priority over file-based config.

## `KimiTools()` — tools + settings without a provider

`KimiTools(overrides?)` installs the configured Moonshot tools and the `/kimi-settings` command
**without** registering (or unregistering) a Kimi provider and without running model discovery.
Use it when you already have a different active provider and only want to layer Kimi's tools and
settings on top:

```typescript
import { KimiTools } from "pi-provider-kimi-code";

main(process.argv.slice(2), {
  extensionFactories: [KimiTools({ tools: { moonshot_search: { enabled: true } } })],
});
```

It takes the same `KimiCodeConfigPatch` overrides as `KimiCode()` and shares the
one-install-per-`ExtensionAPI`-handle guard with it. Its `/kimi-settings` save path never
re-registers a provider (there is none to own), and `provider.mode` has no effect in this mode
(there is no chat transport to select a wire shape for). `provider.identityHeaders` still applies
— it controls which headers `moonshot_search`/`moonshot_fetch` themselves send
(`src/tools/moonshot.ts`), independent of whether a chat provider is registered.
