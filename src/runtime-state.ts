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

// R2 reasoning-key dialect. This is the intersection of two sets, not a copy
// of the full vendored provenance triple (reasoning-key.ts @ pin
// 7c919f0376): the fork parser's observable `reasoningFields` — the ONLY
// channel that ever populates a thinking block's `thinkingSignature`
// (.pi-fork/checkout/packages/ai/src/api/openai-completions.ts:488) —
// are "reasoning_content" / "reasoning" / "reasoning_text", intersected
// with the vendored dialect's valid outbound keys. "reasoning_details"
// (OpenRouter, array-typed) is excluded: the fork parser never surfaces it,
// so accepting it here would be unobservable dead state. "reasoning_text"
// is excluded too: it is a Pi-ism, not a Kimi wire dialect key, so accepting
// it would risk echoing it back to Moonshot outbound (see
// tests/reasoning-key-echo.test.ts's "does not flip the dialect for a wire
// key outside the vendored known set"). We cannot import the vendored
// constants at runtime — reasoning-key.ts uses a TypeScript parameter
// property (`stripSafe: false`) that Node's strip-only loader rejects — so
// this narrowed set is re-declared here and pinned as an intentional subset
// of the vendored provenance triple by tests/vendor-drift.test.ts.
export const KNOWN_REASONING_KEYS = ["reasoning_content", "reasoning"] as const;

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
  // User-facing notifier bound to Pi's ExtensionContext.ui.notify in the
  // session_start handler (index.ts). The ONLY channel for surfacing a
  // provider-side warning to the user: it renders through the active mode's UI
  // (TUI overlay / RPC message / headless no-op) instead of writing raw to
  // stderr, so a catalog-refresh diagnostic never paints over the prompt or
  // pollutes an SDK/non-interactive stdout. Undefined until the first
  // session_start; every notify site guards with `?.`.
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  // Dedupe for the degraded-catalog notice: per-factory (WS-F), like
  // warnedDuplicateToolNames above. True once announced; a later healthy
  // refresh clears it (resetCatalogMetadataWarning) so a fresh degradation
  // re-announces instead of staying silent for the session.
  warnedCatalogMetadataMissing?: boolean;
}
