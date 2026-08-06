/**
 * Kimi Code Provider Extension
 *
 * Provides access to Kimi models via OAuth device code flow.
 * API endpoint: https://api.kimi.com/coding (Anthropic Messages compatible)
 *
 * Usage:
 *   pi -e ~/workshop/pi-provider-kimi-code
 *   # Then /login kimi-coding, or set KIMI_API_KEY=...
 *
 * Source layout:
 *   src/constants.ts  — module-level consts + env-driven configuration
 *   src/device.ts     — device id + kimi-cli-compatible request headers
 *   src/auth.ts       — purpose-based resolution + forced 401 refresh +
 *                       response-error classification via Pi's ModelRegistry
 *   src/kimi-cli-credentials.ts — read-only upstream Kimi Code CLI credential
 *                       parsing (future import command)
 *   src/models.ts     — /v1/models discovery + extras-merging helpers
 *   src/payload.ts    — payload pipeline + file upload + transforms
 *   src/project-trust.ts — project config approval compatibility helpers
 *   src/stream.ts     — empty-response filter + streamSimpleKimi orchestrator
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionFactory,
  type ModelRegistry,
  piForkCapabilities,
} from "@earendil-works/pi-coding-agent";
import { Input, SettingsList, type SettingItem, truncateToWidth } from "@earendil-works/pi-tui";
import os from "node:os";

import { forceRefreshKimiAuth, resolveKimiAuth } from "./src/auth.ts";
import {
  type KimiCodeConfig,
  type KimiCodeConfigPatch,
  KIMI_TOOL_NAMES,
  loadHomeKimiCodeConfig,
  loadKimiCodeConfig,
  loadProjectKimiCodeConfig,
  saveHomeKimiCodeConfig,
  saveProjectKimiCodeConfig,
  type KimiToolName,
} from "./src/config.ts";
import {
  NATIVE_KIMI_API,
  OVERRIDE_KIMI_API,
  PROVIDER_ID,
  PROVIDER_VERSION,
  getDefaultBaseUrl,
} from "./src/constants.ts";
import {
  type KimiOAuthExtras,
  KIMI_CODING_MODEL_ID,
  assertNativeKimiApiMatchesOverlay,
  buildOverrideModels,
  getKimiModelMetadata,
  hasKimiModelMetadata,
  resolveKimiModelConfig,
} from "./src/models.ts";
import { discoverKimiModelMetadata } from "./src/catalog.ts";
import { assertKimiForkCapabilities } from "./src/fork-capabilities.ts";
import { isKimiProjectConfigApproved } from "./src/project-trust.ts";
import {
  type KimiConfigScope,
  buildSettingsTheme,
  formatByteSize,
  formatScopeDescription,
  parseByteSizeInput,
} from "./src/settings-ui.ts";
import { setStoreResolvedKimiConfig, streamSimpleKimi } from "./src/stream.ts";
import { fetchKimiUsageSnapshot, getKimiUsageToken } from "./src/usage.ts";
import { buildMoonshotFetchTool, buildMoonshotSearchTool } from "./src/tools/moonshot.ts";
import { buildKimiDatasourceTool } from "./src/tools/datasource.ts";
interface KimiRuntimeState {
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

function buildKimiTool(toolName: KimiToolName, state: KimiRuntimeState) {
  const opts = {
    defaultCollapsed: state.config.tools[toolName].default_collapsed,
    registry: state.modelRegistry,
  };
  if (toolName === "moonshot_search") return buildMoonshotSearchTool(opts);
  if (toolName === "moonshot_fetch") return buildMoonshotFetchTool(opts);
  if (toolName === "kimi_datasource") return buildKimiDatasourceTool(opts);
  return undefined;
}

function registerConfiguredMoonshotTools(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
  options: { updateActiveTools: boolean },
): void {
  const config = state.config;
  for (const toolName of KIMI_TOOL_NAMES) {
    if (config.tools[toolName].enabled) {
      const tool = buildKimiTool(toolName, state);
      if (tool) pi.registerTool(tool);
    }
  }

  if (!options.updateActiveTools) return;

  const activeTools = new Set(pi.getActiveTools());
  for (const toolName of KIMI_TOOL_NAMES) {
    if (config.tools[toolName].enabled) {
      activeTools.add(toolName);
    } else {
      activeTools.delete(toolName);
    }
  }
  pi.setActiveTools([...activeTools]);
}

function reloadEffectiveKimiRuntimeConfig(
  state: KimiRuntimeState,
  cwd: string,
  projectTrusted: boolean,
): KimiCodeConfig {
  const config = loadKimiCodeConfig(
    { cwd, home: os.homedir(), includeProject: projectTrusted },
    state.overrides,
  );
  state.cwd = cwd;
  state.config = config;
  state.projectTrusted = projectTrusted;
  setStoreResolvedKimiConfig({
    model: resolveKimiModelConfig(
      config.model,
      getKimiModelMetadata(state.modelExtras, KIMI_CODING_MODEL_ID),
    ),
    protocol: config.protocol,
    uploads: config.uploads,
    modelRegistry: state.modelRegistry,
  });
  return config;
}

function applyEffectiveKimiRuntimeConfig(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
  cwd: string,
  options: { updateActiveTools: boolean; projectTrusted: boolean },
): KimiCodeConfig {
  const config = reloadEffectiveKimiRuntimeConfig(state, cwd, options.projectTrusted);
  registerConfiguredMoonshotTools(pi, state, options);
  return config;
}

async function refreshModelExtras(state: KimiRuntimeState, token: string | null): Promise<boolean> {
  if (!token) return false;
  const extras = await discoverKimiModelMetadata(token, state.config.protocol, {
    refreshAccessToken: (rejectedToken) => forceRefreshKimiAuth(state.modelRegistry, rejectedToken),
  });
  if (Object.keys(extras).length === 0) return false;
  Object.assign(state.modelExtras, extras);
  return true;
}

// A single discovery attempt per call: forced refresh (via getProviderAuth)
// is now explicit at the point of use, so there is no more implicit
// near-expiry rotation to race against and no "did the token change
// underneath us" retry to run (plan PR 3, R-5 — this used to retry once when
// the stored token changed between two getKimiUsageToken() reads). Catalog
// discovery failure still never degrades the baseline (§6): the caller
// always has the pure native/override clone regardless of this outcome.
async function discoverModelExtras(state: KimiRuntimeState): Promise<boolean> {
  const token = await getKimiUsageToken(state.modelRegistry);
  return refreshModelExtras(state, token);
}

async function openSettingsMenu(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  state: KimiRuntimeState,
): Promise<void> {
  // Command handlers always receive a live ctx.modelRegistry, independent of
  // whether session_start has fired yet on this state — keep it current here
  // too rather than trusting only the session_start assignment (plan PR 3).
  state.modelRegistry = ctx.modelRegistry;
  // Resolved once here (rather than via getKimiUsageToken) so the
  // human-readable auth-source label (WS-D item 2, AuthResult.source) is
  // available to display alongside the usage summary below.
  const resolvedAuth = await resolveKimiAuth(state.modelRegistry, "usage");
  const usageToken = resolvedAuth?.token ?? null;
  const [usageSnapshot, modelsRefreshed] = await Promise.all([
    fetchKimiUsageSnapshot({ token: usageToken ?? undefined, registry: state.modelRegistry }),
    refreshModelExtras(state, usageToken),
  ]);
  if (modelsRefreshed) await registerKimiProvider(pi, state);
  const usage = usageSnapshot.summary;
  const authSource = resolvedAuth?.source;

  const projectTrusted = await isKimiProjectConfigApproved(ctx, ctx.cwd);
  const homeDraft = loadHomeKimiCodeConfig(os.homedir());
  const drafts: Record<KimiConfigScope, KimiCodeConfig> = {
    project: projectTrusted ? loadProjectKimiCodeConfig(ctx.cwd) : homeDraft,
    home: homeDraft,
  };
  let scope: KimiConfigScope = projectTrusted ? "project" : "home";
  let dirty = false;

  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    const settingsTheme = buildSettingsTheme(theme);

    let list: SettingsList;

    const toolLabel = (toolName: KimiToolName) => {
      if (toolName === "moonshot_search") return "Search tool";
      if (toolName === "moonshot_fetch") return "Fetch tool";
      return "Real-world data API";
    };

    const formatToolMenuValue = (toolName: KimiToolName) => {
      const tool = drafts[scope].tools[toolName];
      if (!tool.enabled) return "disabled";
      return tool.default_collapsed ? "enabled without preview" : "enabled with preview";
    };

    const refreshDisplays = () => {
      scopeItem.description = formatScopeDescription(scope, ctx.cwd);
      for (const toolName of KIMI_TOOL_NAMES) {
        list.updateValue(toolName, formatToolMenuValue(toolName));
      }
      list.updateValue("protocol", drafts[scope].protocol);
      list.updateValue("uploadThreshold", formatByteSize(drafts[scope].uploads.thresholdBytes));
    };

    const save = () => {
      if (scope === "project" && !projectTrusted) {
        ctx.ui.notify("Project config cannot be saved until the project is trusted.", "warning");
        return;
      }
      try {
        saveScopeKimiCodeConfig(scope, ctx.cwd, drafts[scope]);
        applyEffectiveKimiRuntimeConfig(pi, state, ctx.cwd, {
          updateActiveTools: true,
          projectTrusted: scope === "project" ? true : projectTrusted,
        });
        dirty = true;
      } catch (error: unknown) {
        ctx.ui.notify((error as Error).message, "error");
      }
    };

    const onChange = (id: string, newValue: string) => {
      if (id === "scope") {
        scope = newValue as KimiConfigScope;
        refreshDisplays();
        return;
      }
      if (id === "protocol") {
        drafts[scope].protocol = newValue as KimiCodeConfig["protocol"];
        list.updateValue(id, newValue);
        save();
        return;
      }
      if (id === "uploadThreshold") {
        const bytes = parseByteSizeInput(newValue);
        if (bytes === undefined || bytes <= 0) {
          ctx.ui.notify("Upload threshold must be a positive size, for example 2 MiB", "error");
          return;
        }
        drafts[scope].uploads.thresholdBytes = bytes;
        list.updateValue(id, formatByteSize(bytes));
        save();
        return;
      }
      const toolMatch = /^(?<tool>.+):(?<field>enabled|collapsed)$/.exec(id);
      if (toolMatch?.groups) {
        const toolName = toolMatch.groups.tool as KimiToolName;
        const field = toolMatch.groups.field as "enabled" | "collapsed";
        if (field === "enabled") {
          drafts[scope].tools[toolName].enabled = newValue === "true";
        } else {
          drafts[scope].tools[toolName].default_collapsed = newValue !== "true";
        }
        list.updateValue(toolName, formatToolMenuValue(toolName));
        save();
      }
    };

    const scopeItem: SettingItem = {
      id: "scope",
      label: "Config scope",
      description: projectTrusted
        ? formatScopeDescription(scope, ctx.cwd)
        : "Project config disabled until the project is trusted; editing home config only",
      currentValue: scope,
      values: projectTrusted ? ["project", "home"] : ["home"],
    };

    const items: SettingItem[] = [scopeItem];
    for (const toolName of KIMI_TOOL_NAMES) {
      items.push({
        id: toolName,
        label: toolLabel(toolName),
        description: `Configure ${toolName} registration and preview defaults`,
        currentValue: formatToolMenuValue(toolName),
        submenu: (_current, submenuDone) =>
          new SettingsList(
            [
              {
                id: `${toolName}:enabled`,
                label: "Enabled",
                description: `Register ${toolName} at session start`,
                currentValue: String(drafts[scope].tools[toolName].enabled),
                values: ["true", "false"],
              },
              {
                id: `${toolName}:collapsed`,
                label: "Show preview",
                description: `Show ${toolName} result previews by default`,
                currentValue: String(!drafts[scope].tools[toolName].default_collapsed),
                values: ["true", "false"],
              },
            ],
            2,
            settingsTheme,
            onChange,
            () => submenuDone(),
          ),
      });
    }
    items.push({
      id: "protocol",
      label: "Protocol",
      description: "API protocol for Kimi requests",
      currentValue: drafts[scope].protocol,
      values: ["openai", "anthropic"],
    });
    items.push({
      id: "uploadThreshold",
      label: "Upload threshold",
      description: "Max size for inline file uploads",
      currentValue: formatByteSize(drafts[scope].uploads.thresholdBytes),
      submenu: (_current, submenuDone) => {
        const input = new Input();
        input.setValue(formatByteSize(drafts[scope].uploads.thresholdBytes));
        input.onSubmit = (value) => {
          const bytes = parseByteSizeInput(value);
          if (bytes === undefined || bytes <= 0) {
            ctx.ui.notify("Upload threshold must be a positive size, for example 2 MiB", "error");
            submenuDone();
            return;
          }
          submenuDone(formatByteSize(bytes));
        };
        input.onEscape = () => submenuDone();
        return input;
      },
    });

    list = new SettingsList(items, items.length, settingsTheme, onChange, () => done(), {
      enableSearch: true,
    });

    return {
      items,
      onChange,
      render(width: number) {
        const usageLines = usage.split("\n").map((line) => truncateToWidth(`  ${line}`, width));
        // WS-D item 2: display the resolved AuthResult.source as the
        // auth-source label (e.g. "OAuth", "KIMI_API_KEY").
        const authSourceLines = authSource
          ? [truncateToWidth(theme.fg("dim", `  Auth source: ${authSource}`), width)]
          : [];
        return [
          truncateToWidth(
            theme.fg("accent", theme.bold(`Kimi settings (provider v${PROVIDER_VERSION})`)),
            width,
          ),
          "",
          truncateToWidth(theme.fg("accent", theme.bold("Kimi usage")), width),
          ...usageLines,
          ...authSourceLines,
          "",
          ...list.render(width),
        ];
      },
      handleInput(data: string) {
        list.handleInput?.(data);
        tui.requestRender();
      },
      invalidate() {
        list.invalidate();
      },
    };
  });

  if (dirty) await ctx.reload();
}

function saveScopeKimiCodeConfig(
  scope: KimiConfigScope,
  cwd: string,
  config: KimiCodeConfig,
): void {
  if (scope === "project") {
    saveProjectKimiCodeConfig(cwd, config);
  } else {
    saveHomeKimiCodeConfig(os.homedir(), config);
  }
}

// Native companion mode (default): a minimal overlay carrying only `api` +
// `streamSimple` — no models, oauth, apiKey, or baseUrl. Pi's builtin
// kimi-coding provider keeps its own models, auth, base URL, headers, and
// compat untouched (§4.2: an extension omitting oauth/apiKey inherits native
// auth; passing either would replace it — E1). The composer passes native
// models through field-for-field, and streamSimpleKimi dispatches on each
// model's own canonical `api` (src/stream.ts), so this overlay never
// constructs or projects model metadata itself (WS-B item 1).
function registerNativeKimiOverlay(pi: ExtensionAPI): void {
  pi.registerProvider(PROVIDER_ID, {
    api: NATIVE_KIMI_API,
    streamSimple: streamSimpleKimi,
  });
}

// kimi-override mode (explicit, D3 — never inferred from `protocol`): clone
// the cached native snapshot (R6) onto the single override transport
// (openai-completions at /coding/v1), overlaying only server-advertised
// catalog fields (src/models.ts buildOverrideModels). Still no oauth/apiKey
// (E1 — native auth is reused in both modes). A no-op before the first
// session_start has cached a snapshot (nothing to clone yet); harmless,
// since session_start always registers again once it has one (R6 comment on
// KimiRuntimeState.nativeSnapshot).
function registerKimiOverrideProvider(pi: ExtensionAPI, state: KimiRuntimeState): void {
  if (!state.nativeSnapshot) return;
  pi.registerProvider(PROVIDER_ID, {
    api: OVERRIDE_KIMI_API,
    baseUrl: getDefaultBaseUrl("openai"),
    streamSimple: streamSimpleKimi,
    models: buildOverrideModels(
      state.nativeSnapshot,
      state.modelExtras,
      state.config.model.reasoningMap,
    ),
  });
}

async function registerKimiProvider(pi: ExtensionAPI, state: KimiRuntimeState): Promise<void> {
  if (state.config.provider.mode === "kimi-override") {
    registerKimiOverrideProvider(pi, state);
    return;
  }
  registerNativeKimiOverlay(pi);
}

// Silent-inert guard (§4.2/§4.4, §10 I10), run once per session_start before
// (re-)registering: read the native models via the composed provider (native
// passthrough while no `models` overlay is registered) and warn on any
// model.api divergence from the overlay we are about to install. In
// kimi-override mode this doubles as the R6 snapshot capture — cache once,
// since a later read (after the override has registered) would return the
// override's own clones instead of native data.
function captureNativeSnapshotAndAssert(ctx: ExtensionContext, state: KimiRuntimeState): void {
  if (state.config.provider.mode === "kimi-override" && state.nativeSnapshot) return;
  const nativeModels = ctx.modelRegistry?.getProvider(PROVIDER_ID)?.getModels();
  if (!nativeModels) return;
  assertNativeKimiApiMatchesOverlay(nativeModels, NATIVE_KIMI_API);
  if (state.config.provider.mode === "kimi-override") state.nativeSnapshot = nativeModels;
}

// What pi throws from any `pi` method once the extension runtime behind it has
// been retired, which is what a /reload does. Same wording on every version
// this extension supports (0.78.1 through 0.83.0); if it ever changes, the
// worst case is that a reload race gets logged instead of ignored.
const STALE_EXTENSION_RUNTIME_PREFIX = "This extension ctx is stale";

let pendingModelDiscovery: Promise<void> = Promise.resolve();

/**
 * Resolves once the discovery started by the most recent extension load has
 * settled. Nothing in the runtime waits for it; it exists so tests can observe
 * the deferred registration without polling.
 */
export function kimiModelDiscoverySettled(): Promise<void> {
  return pendingModelDiscovery;
}

// pi's extension loader awaits this factory before it builds the session, and
// the TUI only draws its first frame after that returns, so a network round
// trip here is a stall the user sees on every launch and every /reload. The
// stored OAuth credential already carries the last known catalog (pi replays it
// through oauth.modifyModels), so register what the config describes right away
// and fold the fresh metadata in when it lands.
function startModelDiscovery(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pendingModelDiscovery = discoverModelExtras(state)
    .then((discovered) => {
      if (!discovered) return;
      reloadEffectiveKimiRuntimeConfig(state, state.cwd, state.projectTrusted);
      return registerKimiProvider(pi, state);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // A /reload retires this extension runtime while discovery may still be
      // in flight, and registering against a retired runtime throws. The
      // reloaded factory runs its own discovery, so there is nothing to redo.
      if (message.startsWith(STALE_EXTENSION_RUNTIME_PREFIX)) return;
      // Anything else used to surface as an extension load failure, back when
      // this ran inside the factory. Deferring it must not make it invisible:
      // the provider stays registered with the metadata it already had, and
      // the user needs to know why it stopped refreshing.
      console.error("[kimi-coding] deferred model discovery failed:", message);
    });
}

// WS-A item 4: a second KimiCode() install against an already-installed
// ExtensionAPI handle is an actionable configuration error, not a silent
// double-registration. Keyed on the `pi` handle itself (not the factory
// instance) so separate `pi` handles / separate agents stay isolated —
// exactly the isolation a duplicate install on the SAME handle would break.
const installedExtensionApis = new WeakSet<ExtensionAPI>();

export function KimiCode(overrides?: KimiCodeConfigPatch): ExtensionFactory {
  return async (pi: ExtensionAPI) => {
    assertKimiForkCapabilities(piForkCapabilities);
    if (installedExtensionApis.has(pi)) {
      throw new Error(
        "pi-provider-kimi-code is already installed on this Pi extension API handle. " +
          "KimiCode() must not be invoked more than once for the same ExtensionAPI.",
      );
    }
    installedExtensionApis.add(pi);
    const cwd = process.cwd();
    const config = loadKimiCodeConfig(
      { cwd, home: os.homedir(), includeProject: false },
      overrides,
    );
    const state: KimiRuntimeState = {
      cwd,
      config,
      modelExtras: {},
      projectTrusted: false,
      overrides,
    };
    reloadEffectiveKimiRuntimeConfig(state, cwd, false);
    await registerKimiProvider(pi, state);

    registerConfiguredMoonshotTools(pi, state, { updateActiveTools: false });

    pi.on("session_start", async (_event, ctx) => {
      // Every auth-consuming call in this file — usage, discovery,
      // uploads, Moonshot tools — reaches Pi's canonical getProviderAuth
      // through this one field (plan PR 3, D-A). Set it before anything
      // below that might read it.
      state.modelRegistry = ctx.modelRegistry;
      // The factory-time startModelDiscovery call below always no-ops now:
      // state.modelRegistry does not exist yet at factory time, so
      // getKimiUsageToken has nothing to resolve through. Re-trigger once a
      // registry is actually available, guarded so a session that already
      // has a catalog never re-fetches on every session_start (plan PR 3).
      if (
        state.config.provider.mode === "kimi-override" &&
        !hasKimiModelMetadata(state.modelExtras)
      ) {
        startModelDiscovery(pi, state);
      }
      const projectTrusted = await isKimiProjectConfigApproved(ctx, ctx.cwd);
      applyEffectiveKimiRuntimeConfig(pi, state, ctx.cwd, {
        updateActiveTools: true,
        projectTrusted,
      });
      captureNativeSnapshotAndAssert(ctx, state);
      await registerKimiProvider(pi, state);
    });

    pi.registerCommand("kimi-settings", {
      description: "Show Kimi usage and configure optional Kimi tools",
      handler: async (_args, ctx) => {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("/kimi-settings requires TUI mode", "error");
          return;
        }
        await openSettingsMenu(pi, ctx, state);
      },
    });

    // Native mode runs zero authenticated network I/O during factory/session
    // start (§6); the kimi-override transport is the only consumer of the
    // discovered catalog (WS-B item 2 / WS-C, C6).
    if (state.config.provider.mode === "kimi-override") {
      startModelDiscovery(pi, state);
    }
  };
}

export default KimiCode();
