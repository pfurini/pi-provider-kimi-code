# Identity truth table (D5)

This document mirrors the machine-readable table in
[`src/identity-modes.ts`](../src/identity-modes.ts), which is the single source
of truth consumed by the identity middleware (`src/device.ts` resolver). Keep the
two in lockstep; the middleware reads the data module, not this file.

> The README privacy table (WS-I / PR 9) is generated from `src/identity-modes.ts` (the
> machine-readable D5 table in code — the same source of truth this document mirrors), via
> `scripts/generate-privacy-table.ts`. Update the data module and this doc together; the README
> table regenerates itself (`node scripts/generate-privacy-table.ts --write`) and needs no manual
> edit.

`provider.identityHeaders` selects the mode. Default: `native`.

- `<V>` = `KIMI_UPSTREAM_VERSION` (`src/constants.ts` — no fixed value quoted here; this doc is not
  test-gated the way the README table is, and a hardcoded snapshot would just rot again).
- `<P>` = `PROVIDER_VERSION` (`src/constants.ts`, same note).
- "none" = the header is not sent.

## Axes

Rows = identity mode. Columns = request class. Six request classes:

- `chat` — the model request itself.
- `catalog` — `GET {base}/v1/models` discovery.
- `uploads` — file uploads to `{base}/v1/files`.
- `usage` — the usage snapshot fetch.
- `search` / `fetch` — the Moonshot search / fetch tools.

## Chat class

| field | native | minimal | kimi-code-compatible |
|---|---|---|---|
| User-Agent | none (defer to model/provider) | `pi-provider-kimi-code/<P>` | `kimi-code-cli/<V>` |
| X-Msh-Platform | none | none | `kimi_code_cli` † |
| X-Msh-Version | none | none | `<V>` |
| X-Msh-Device-Name | none | none | `os.hostname()` |
| X-Msh-Device-Model | none | none | `computeDeviceModel()` |
| X-Msh-Os-Version | none | none | `os.release()` |
| X-Msh-Device-Id | none | none | stable UUID (lazy file) |
| device_id file touched | no | no | yes (only here) |
| custom-header precedence | lowest, reserved-filtered | lowest, reserved-filtered | lowest, reserved-filtered |

## Non-chat classes (catalog, uploads, usage, search, fetch)

`native` ≡ `minimal` for every non-chat class: a Pi-specific User-Agent
(`pi-provider-kimi-code/<P>`), no `X-Msh-*`, and no device id. These are the
package's own authenticated HTTP calls to Moonshot; there is no native identity
to inherit, and sending Node's default fetch User-Agent — a value nobody chose
and the D5 probe never tested — would be worse than a deliberate Pi UA
(reconciliation §5.2). `kimi-code-compatible` sends the full upstream identity
set exactly as in the chat table above.

| field | native ≡ minimal | kimi-code-compatible |
|---|---|---|
| User-Agent | `pi-provider-kimi-code/<P>` | `kimi-code-cli/<V>` |
| X-Msh-* (all six) | none | full set (as chat) |
| device_id file touched | no | yes |
| custom-header precedence | lowest, reserved-filtered | lowest, reserved-filtered |

## Custom headers

`KIMI_CODE_CUSTOM_HEADERS` applies in **all** modes at the lowest precedence,
reserved-filtered: it can never override auth, content-negotiation, or any
`X-Msh-*` header (`isReservedProviderHeader`).

## Live-probe status

† Server acceptance of the `native`/`minimal` identity and of the
`kimi_code_desktop`-style platform token on the `/coding/v1` endpoint is
**pending the PR 1 live identity probe (committed, not yet run)**. Until that
probe runs, `kimi-code-compatible` (the pre-PR-4 behavior) is the only mode
verified against the live server.
