# Third-Party Notices

This package vendors a small set of pure source modules from the **kimi-code**
project ([github.com/MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)),
redistributed here under the MIT License. The vendored files live under
`src/vendor/kimi-code/` at their upstream `src/`-relative subpaths and are kept
**byte-verbatim**; `vendor/manifest.json` records the pinned commit and a SHA-256
for each file, and `tests/vendor-drift.test.ts` enforces that they match.

## Provenance

Pinned upstream commit: `7c919f0376c0331d0d057ef3643c7adcc2c55802` (kimi-code 0.33.0).

| Upstream path | Vendored path |
| --- | --- |
| `packages/agent-core-v2/src/kosong/provider/providers/kimi/kimi-schema.ts` | `src/vendor/kimi-code/kosong/provider/providers/kimi/kimi-schema.ts` |
| `packages/agent-core-v2/src/kosong/provider/providers/kimi/kimi-errors.ts` | `src/vendor/kimi-code/kosong/provider/providers/kimi/kimi-errors.ts` |
| `packages/agent-core-v2/src/kosong/provider/bases/openai/reasoning-key.ts` | `src/vendor/kimi-code/kosong/provider/bases/openai/reasoning-key.ts` |
| `packages/agent-core-v2/src/kosong/provider/bases/tool-call-id.ts` | `src/vendor/kimi-code/kosong/provider/bases/tool-call-id.ts` |
| `packages/oauth/src/identity.ts` | `src/vendor/kimi-code/oauth/identity.ts` |
| `packages/oauth/src/constants.ts` | `src/vendor/kimi-code/oauth/constants.ts` |

The small resolution shims beside them (`_base/errors/errors.ts`,
`kosong/protocol/errors.ts`, `kosong/contract/errors.ts`,
`kosong/contract/message.ts`, `kosong/contract/provider.ts`, `oauth/types.ts`)
are **our** code, not upstream, and are excluded from the manifest checksum set.

## License — kimi-code

```
MIT License

Copyright (c) 2026 Moonshot AI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
