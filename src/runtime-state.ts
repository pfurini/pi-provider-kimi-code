// Factory-owned runtime state (WS-F). One KimiRuntimeState per KimiCode()
// factory: every request-shaping value the provider reads lives here, not in a
// module global, so two factories in one process stay isolated. Kept in its own
// module so companion.ts, provider-override.ts, stream.ts, and index.ts can all
// import it without an import cycle.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { KimiCodeConfig, KimiCodeConfigPatch } from "./config.ts";
import type { KimiOAuthExtras } from "./models.ts";

export interface KimiRuntimeState {
  cwd: string;
  config: KimiCodeConfig;
  modelExtras: KimiOAuthExtras;
  projectTrusted: boolean;
  overrides?: KimiCodeConfigPatch;
  // kimi-override mode only (R6): the native model list, snapshotted once
  // from ctx.modelRegistry BEFORE the first override registration. Reading
  // it again after registering would clone the override's own clones —
  // getProvider().getModels() returns the composed (currently-registered)
  // list, native only while no `models` overlay is registered.
  nativeSnapshot?: readonly Model<Api>[];
  // Set from ctx.modelRegistry in the session_start handler (plan PR 3,
  // D-A): undefined until the first session_start (bare pre-session callers
  // route through the fork's composed default stream function, WS-P). The
  // sole entry point for every auth-consuming call in this file.
  modelRegistry?: ModelRegistry;
}
