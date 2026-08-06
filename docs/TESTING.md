# Testing

## Local Checks

```bash
npm test
npm run check
npm run lint
```

## Live E2E Suites

All live suites require `KIMI_API_KEY`. `scripts/test_e2e.sh` is the run-all entry point; it invokes the focused suites below in order.

```bash
KIMI_API_KEY=sk-... ./scripts/test_e2e.sh
```

The two `node:test` live suites take a subscription bearer instead. Pi will mint one from its own
credential store (refreshing under its lock — never read `~/.pi/agent/auth.json` directly):

```bash
KIMI_LIVE=1 KIMI_LIVE_BEARER="$(pi auth print-bearer-token --model k3 --provider kimi-coding --min-expiry 2m)" \
  node --test tests/live-contracts.test.ts tests/live-e2e.test.ts
```

Kimi access tokens are short-lived (~15 minutes), so a `--min-expiry` above their remaining
lifetime fails with `Failed to resolve credential` rather than forcing a refresh — keep it small.

### Known live-run caveats (observed 2026-08-06)

| Symptom | Cause | Action |
| --- | --- | --- |
| `moonshot fetch` fails with `500 server_error` | The Moonshot `/fetch` service was returning `server_error` for every URL (bare `curl` reproduces it); `/search` was unaffected | Server-side outage — no package change; re-run when the service recovers |
| `deferred tools` fails on a K2.7 model | The server rejects `messages[].tools` on `kimi-for-coding`/`-highspeed` with `400 tokenization failed` | Expected: the probe runs on `k3`. See the README deferred-tools note |
| `/files` upload returns `500` for a hand-crafted minimal PNG | Content-specific server rejection; well-formed encodings up to 12 MiB upload fine | Keep image fixtures as real encoder output |

### Native vs override framing (WS-J)

The full live matrix (plan §7 WS-J) runs in **`kimi-override` mode as the operative path** —
that is the transport most likely to drift from the official `kimi-code` CLI's own wire shape,
since it is this package's own clone/registration logic, not a passthrough. **`native` mode is
the regression baseline** — a much thinner surface (a `{api, streamSimple}` overlay on Pi's own
provider), exercised to confirm the companion overlay itself does not diverge from Pi's native
request/response shape.

**Known gap:** several of the scripts below (`smoke.sh`, `provider-payload.sh`,
`cache/parameters.sh`, `cache/identity.sh`) still set `KIMI_CODE_PROTOCOL` to select a wire
protocol. That env var predates the `provider.mode` design (plan PR 7) and **`config.ts` no
longer reads it at all** — setting it in these scripts today is a silent no-op; the scripts
always exercise whatever `provider.mode` the ambient config resolves to. This is a stale-test-infra
finding recorded here rather than fixed in this PR (docs-only scope) — a follow-up needs to
reparametrize these scripts by writing a `provider.mode` config file (or passing
`KimiCode({provider:{mode}})` through a harness) instead of setting the retired env var.

The cache suites issue many requests and some have long waits. Run an individual suite while investigating one behavior.

| Suite                                     | Purpose                                                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `scripts/e2e/model-contract.sh`           | Reads `/v1/models` and reports model id, protocol, thinking capability, `think_efforts`, context, and input modalities.       |
| `scripts/e2e/api-schema-inspect.sh`       | Writes normalized response-schema snapshots for `/models`, `/chat/completions`, and `/messages`; optionally diffs a baseline. |
| `scripts/e2e/smoke.sh`                    | Runs Pi through both wire protocols and the configured thinking-level matrix.                                                 |
| `scripts/e2e/thinking-effort-contract.sh` | Uses `/v1/models` to select a server-declared effort, then verifies `thinking.effort` is accepted on selected protocols.      |
| `scripts/e2e/provider-payload.sh`         | Captures Pi's wire payload and asserts model identity, `thinking.type`, nested effort, and removal of `reasoning_effort`.     |
| `scripts/e2e/file-upload.sh`              | Uploads a large image and verifies an `ms://` reference with the OpenAI endpoint.                                             |
| `scripts/e2e/cache/*.sh`                  | Focused cache probes, grouped by TTL, mechanisms, identity, prefix behavior, parameters, and multimodal/concurrency behavior. `prompt_cache_key` is **not a cache authority** — this package stopped auto-injecting it from `sessionId` (plan PR 5); Kimi's cache is content-based, keyed purely by prompt prefix. These probes measure prefix/TTL/identity behavior, not the effect of any client-supplied key. See [docs/caching.md](caching.md) for the measured mechanism. |

`./scripts/list_models.sh` remains as a compatibility entry point for `scripts/e2e/model-contract.sh`. `./scripts/test_payload_thinking.sh` remains as a compatibility entry point for `scripts/e2e/thinking-effort-contract.sh`.

## Live E2E Variables

| Variable                          | Default                          | Description                                                                                                      |
| --------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `KIMI_API_KEY`                    | required                         | API key used for direct API probes and Pi.                                                                       |
| `KIMI_CODE_BASE_URL`              | `https://api.kimi.com/coding/v1` | Coding API base URL.                                                                                             |
| `KIMI_E2E_MODEL`                  | `kimi-coding/kimi-for-coding`    | Pi model alias for provider smoke tests.                                                                         |
| `KIMI_E2E_WIRE_MODEL`             | `kimi-for-coding`                | Wire model id used by direct API contract suites.                                                                |
| `KIMI_E2E_EFFORT`                 | model default                    | A server-declared effort to test. The contract suite rejects values not listed in `think_efforts.valid_efforts`. |
| `KIMI_E2E_EFFORT_PROTOCOLS`       | `openai,anthropic`               | Comma-separated direct protocols for the effort contract suite.                                                  |
| `KIMI_E2E_EXPECT_THINKING_EFFORT` | `none`                           | Expected nested effort in provider payload captures; `none` requires the field to be absent.                     |
| `KIMI_E2E_SCHEMA_ENDPOINTS`       | `models,openai,anthropic`        | Comma-separated endpoints queried by the schema inspection suite.                                                |
| `KIMI_E2E_SCHEMA_OUTPUT`          | temporary file                   | Destination for the normalized API schema snapshot.                                                              |
| `KIMI_E2E_SCHEMA_BASELINE`        | unset                            | Existing snapshot to diff against; a difference makes the suite fail.                                            |
| `KIMI_E2E_THINKING_LEVELS`        | `off low medium high`            | Pi thinking levels exercised by the smoke suite.                                                                 |
| `KIMI_E2E_VERBOSE`                | `1`                              | Print suite setup and Pi version.                                                                                |
| `KIMI_E2E_CACHE_REPEAT`           | `2000`                           | Long-text repeat count used by cache suites.                                                                     |
| `KIMI_E2E_SKIP_TTL_UPPER`         | `1`                              | Set to `0` to run the 30-minute TTL upper-bound probe.                                                           |
| `KIMI_E2E_SKIP_VERY_LARGE_CACHE`  | `1`                              | Set to `0` to run the very-large-context cache probe.                                                            |
| `KIMI_E2E_KEEP_CAPTURES`          | `0`                              | Set to `1` to retain provider-payload captures under `/tmp`.                                                     |

## Provider Payload Capture

`provider-payload.sh` starts a loopback capture proxy, forwards the request to Kimi, and removes captures by default. It persists redacted `Authorization` and `x-api-key` headers. To inspect a retained capture:

```bash
KIMI_API_KEY=sk-... KIMI_E2E_KEEP_CAPTURES=1 ./scripts/e2e/provider-payload.sh
CAPTURE_DIR=/tmp/kimi-provider-payload-... node scripts/kimi-compat/inspect_captures.mjs
CAPTURE_DIR=/tmp/kimi-provider-payload-... node scripts/kimi-compat/dump_raw_request.mjs
```

For manual proxy use, `KIMI_CODE_BASE_URL` must retain the `/coding/v1` prefix:

```bash
CAPTURE_PORT=8787 CAPTURE_TARGET_ORIGIN=https://api.kimi.com CAPTURE_DIR=/tmp/kimi-captures \
  node scripts/kimi-compat/capture_proxy.mjs

KIMI_CODE_BASE_URL=http://127.0.0.1:8787/coding/v1 \
  pi -ne -e . --model kimi-coding/kimi-for-coding -p "Say hi." --mode print
```

## Proxy / Networking

If `curl` can reach Kimi but Pi reports `fetch failed`, check `http_proxy`, `https_proxy`, and `all_proxy`. Pi uses Node's `fetch` / undici stack, which can differ from `curl`.
