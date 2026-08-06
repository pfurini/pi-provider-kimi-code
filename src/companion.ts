// Native companion mode (default): a minimal overlay carrying only `api` +
// `streamSimple` — no models, oauth, apiKey, or baseUrl. Pi's builtin
// kimi-coding provider keeps its own models, auth, base URL, headers, and
// compat untouched (§4.2: an extension omitting oauth/apiKey inherits native
// auth; passing either would replace it — E1). The composer passes native
// models through field-for-field, and streamSimpleKimi dispatches on each
// model's own canonical `api` (src/stream.ts), so this overlay never
// constructs or projects model metadata itself (WS-B item 1).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { NATIVE_KIMI_API, PROVIDER_ID } from "./constants.ts";
import type { KimiRuntimeState } from "./runtime-state.ts";
import { createKimiStreamSimple } from "./stream.ts";

export function registerNativeKimiOverlay(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pi.registerProvider(PROVIDER_ID, {
    api: NATIVE_KIMI_API,
    streamSimple: createKimiStreamSimple(state),
  });
}
