// Factory-owned runtime state (WS-F). One KimiRuntimeState per KimiCode()
// factory: every request-shaping value the provider reads lives here, not in a
// module global, so two factories in one process stay isolated. Kept in its own
// module so companion.ts, provider-override.ts, stream.ts, and index.ts can all
// import it without an import cycle.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { KimiCodeConfig, KimiCodeConfigPatch, KimiResolvedModelConfig } from "./config.ts";
import type { KimiOAuthExtras } from "./models.ts";
import type { ToolSchemaCache } from "./tool-schema.ts";

export interface KimiRuntimeState {
  cwd: string;
  config: KimiCodeConfig;
  // The coding model's config resolved against discovered catalog extras,
  // recomputed on every reload (reloadEffectiveKimiRuntimeConfig). The stream
  // closure reads this live instead of the former module-global resolvedStore.
  resolvedModel: KimiResolvedModelConfig;
  modelExtras: KimiOAuthExtras;
  projectTrusted: boolean;
  overrides?: KimiCodeConfigPatch;
  // Factory-owned caches (WS-F): one per state so two factories never share
  // upload results or tool-schema memoization. Created in KimiCode().
  uploadCache: Map<string, string>;
  schemaCache: ToolSchemaCache;
  // Whether this factory owns a provider registration. KimiCode() sets it true;
  // KimiTools() (tools + settings only) sets it false, so the shared settings
  // save path never re-registers a provider it does not own (WS-G item 5).
  registersProvider: boolean;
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
  // Outbound reasoning/thinking wire key echoed to preserved-thinking Kimi
  // endpoints (R2). Per-factory (never module-global, plan §667-669), so
  // interleaved factories/endpoints cannot cross-contaminate the dialect.
  // Seeded to the vendored DEFAULT_REASONING_KEY ("reasoning_content", pin
  // 7c919f0376) at construction; true inbound observation that would flip it to
  // "reasoning" is the §8 `post` response-stream middleware, deferred. Omitted →
  // normalizeKimiPayload resolves the same default at the read site (fail-closed).
  reasoningKey?: string;
  // Last `x-trace-id` response header captured off the streaming path (R3),
  // for surfacing in settings-ui/error troubleshooting (the surface lands in a
  // later WS-I PR; the capture lives here). Last-write-wins: a 401→refresh→retry
  // rebuilds the onResponse binding, so this holds the most recent attempt's id.
  lastTraceId?: string;
}
