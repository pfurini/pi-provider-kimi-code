# Changelog

## 0.7.0

The companion-integration release: this package moves from a replacement
LLM-provider extension (its own `protocol` transport, its own OAuth
device-code flow) to a companion extension that overlays Pi's own built-in
`kimi-coding` provider. See [README.md](README.md) for the full design
(native vs. `kimi-override` mode, identity headers, tools, image pipeline)
and [docs/architecture.md](docs/architecture.md) for the internals. This
entry is the release-notes summary; README.md's [Migration &
rollback](README.md#migration--rollback) section is the authoritative,
kept-current version of the same material.

### Breaking changes

- **Pi support is fork-only (D1).** This package requires the Pi fork build
  that exports the `piForkCapabilities` marker set (WS-P/WS-Q). Activation
  on a published Pi build without that marker fails with an actionable error
  naming the fork requirement — see the "Fork requirement" note at the top
  of README.md.
- **`provider.mode` default is `native`.** A config with no `provider.mode`
  key now runs the parity-baseline native overlay, not the old
  OpenAI-compatible transport. If you relied on the old default, set
  `provider.mode: "kimi-override"` explicitly.
- **The legacy `protocol` config key is removed.** A config file still
  carrying it loads fine — the key is ignored and a one-time console notice
  points at `provider.mode: "kimi-override"` as the replacement. A
  programmatic `KimiCode({ protocol: ... })` call throws a `ConfigError`
  with the same migration message (a code change is under your direct
  control, so this is a hard error, not a deferred warning).
- **`kimi_datasource` is deleted.** A config still carrying
  `tools.kimi_datasource` loads fine — the key is ignored and a one-time
  notice points at the official Kimi datasource MCP plugin, which requires
  its own separate Kimi Code login (see README.md's "Datasource tool"
  section).
- **Image pipeline: gate before upload, compress before upload.**
  Unsupported inline image formats are now refused up front with an
  actionable notice, instead of the previous behavior (silently poisoning
  the session later in the conversation). Oversized images are compressed
  to fit under `KIMI_IMAGE_MAX_EDGE_PX` before the upload threshold applies
  (previously: upload threshold only, no compression).
- **Project trust is now synchronous.** Project-scoped config resolves
  trust via `ctx.isProjectTrusted()` before it is allowed to set
  mode/endpoints/headers/identity; an untrusted project's config cannot
  influence any of those keys.
- **`peerDependencies` pinned to `>=0.83.0 <0.84.0`** (D1, formality only —
  the real compatibility gate is the WS-Q capability probe at activation,
  not semver; the fork self-reports `0.83.0` and semver cannot express
  "fork build").

### Migration

The extension never rewrites your config files; each of the following is
handled automatically the next time one loads:

| If your config has...                     | 0.7.0 behavior                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| no `provider.mode`                         | defaults to `native`; add `provider.mode: "kimi-override"` to keep the old wire shape |
| `protocol: "..."`                          | ignored, one-time warning naming `provider.mode: "kimi-override"`; remove it     |
| `KimiCode({ protocol: ... })` (programmatic) | throws `ConfigError`; switch to `KimiCode({ provider: { mode: "kimi-override" } })` |
| `tools.kimi_datasource`                    | ignored, one-time notice; install the official Kimi datasource MCP plugin instead |

Published (non-fork) Pi builds are no longer a supported target for this
package at all; running on one fails activation with an actionable error.

Full details, plus the Pi-owned-shared-state rollback story (0.7.0 → 0.6.x
is safe) and this package's own config forward-compatibility under 0.6.9,
are in README.md's [Migration & rollback](README.md#migration--rollback)
section.
