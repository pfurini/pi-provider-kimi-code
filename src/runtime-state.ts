// Factory-owned runtime state (WS-F). One KimiRuntimeState per KimiCode()
// factory: every request-shaping value the provider reads lives here, not in a
// module global, so two factories in one process stay isolated. Kept in its own
// module so companion.ts, provider-override.ts, stream.ts, and index.ts can all
// import it without an import cycle.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type {
  KimiCodeConfig,
  KimiCodeConfigPatch,
  KimiResolvedModelConfig,
  KimiToolName,
} from "./config.ts";
import type { KimiOAuthExtras } from "./models.ts";
import type { ToolSchemaCache } from "./tool-schema.ts";

// R2 reasoning-key dialect. Mirrors the vendored reasoning-key.ts constants
// (src/vendor/kimi-code/kosong/provider/bases/openai/reasoning-key.ts @ pin
// 7c919f0376): the priority scan order, whose first entry is the default
// outbound dialect. We cannot import them from the vendored file at runtime —
// it uses a TypeScript parameter property (`stripSafe: false`) that Node's
// strip-only loader rejects — so they are re-declared here and pinned to the
// vendored values by a drift assertion in tests/vendor-drift.test.ts.
export const KNOWN_REASONING_KEYS = [
  "reasoning_content",
  "reasoning_details",
  "reasoning",
] as const;

export type ReasoningKey = (typeof KNOWN_REASONING_KEYS)[number];

export const DEFAULT_REASONING_KEY: ReasoningKey = KNOWN_REASONING_KEYS[0];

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
  // Seeded to DEFAULT_REASONING_KEY ("reasoning_content") at construction and
  // re-derived from each response: the streaming overlay (stream.ts) observes
  // the winning inbound wire key — Pi records it verbatim in every thinking
  // block's `thinkingSignature` — and writes it here so the next turn echoes the
  // same key. Omitted → normalizeKimiPayload resolves the same default at the
  // read site (fail-closed).
  reasoningKey?: string;
  // Last `x-trace-id` response header captured off the streaming path (R3),
  // for surfacing in settings-ui/error troubleshooting (the surface lands in a
  // later WS-I PR; the capture lives here). Last-write-wins: a 401→refresh→retry
  // rebuilds the onResponse binding, so this holds the most recent attempt's id.
  lastTraceId?: string;
  // WS-G item 3 (plan PR 7): tool names this factory has itself registered
  // via pi.registerTool, so a later registration pass on the SAME factory
  // (another session_start, a settings save) recognizes its own prior
  // registration in pi.getAllTools() rather than misreading it as a foreign
  // collision. Per-factory (WS-F), not a module global.
  registeredKimiToolNames?: Set<KimiToolName>;
  // Dedupe for the duplicate-tool-name warning below: per-factory (WS-F),
  // unlike the process-global migration notices (config.ts) — this is a
  // live registration-time diagnostic, not one-time migration documentation.
  warnedDuplicateToolNames?: Set<KimiToolName>;
  // WS-C (plan PR 8): where the currently-registered catalog data came from,
  // set by createKimiRefreshModels (src/catalog.ts) and read by
  // describeCatalogSource for /kimi-settings. Native mode never runs the
  // override catalog path, so it always reports "native" regardless of this
  // field (§6). Per-factory (WS-F).
  catalogSource?: "native" | "live" | "cached";
}
