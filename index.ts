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
 *   src/runtime-state.ts — KimiRuntimeState: the per-factory state (WS-F)
 *   src/device.ts     — device id + the mode-gated identity resolver
 *   src/identity-modes.ts — D5 identity truth table (mode × request class)
 *   src/auth.ts       — purpose-based resolution + forced 401 refresh +
 *                       response-error classification via Pi's ModelRegistry
 *   src/kimi-cli-credentials.ts — read-only upstream Kimi Code CLI credential
 *                       parsing (future import command)
 *   src/catalog.ts    — GET {base}/v1/models discovery (catalog I/O)
 *   src/models.ts     — model building + snapshot/override-merge helpers
 *   src/payload.ts    — normalizeKimiPayload + file upload + transforms
 *   src/companion.ts  — native overlay registration + the provider hooks
 *   src/provider-override.ts — kimi-override registration + snapshot/assert
 *   src/project-trust.ts — project config approval compatibility helpers
 *   src/stream.ts     — empty-response filter + createKimiStreamSimple(state)
 */

import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionFactory,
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
import { PROVIDER_ID, PROVIDER_VERSION } from "./src/constants.ts";
import {
  KIMI_CODING_MODEL_ID,
  getKimiModelMetadata,
  hasKimiModelMetadata,
  resolveKimiModelConfig,
} from "./src/models.ts";
import { discoverKimiModelMetadata } from "./src/catalog.ts";
import {
  registerKimiImageIngestion,
  registerKimiProviderHooks,
  registerNativeKimiOverlay,
} from "./src/companion.ts";
import { registerKimiPromptAddenda } from "./src/prompt-addenda.ts";
import {
  captureNativeSnapshotAndAssert,
  registerKimiOverrideProvider,
} from "./src/provider-override.ts";
import { DEFAULT_REASONING_KEY, type KimiRuntimeState } from "./src/runtime-state.ts";
import { assertKimiForkCapabilities } from "./src/fork-capabilities.ts";
import { isKimiProjectConfigApproved } from "./src/project-trust.ts";
import {
  type KimiConfigScope,
  buildSettingsTheme,
  describeCatalogSource,
  formatActiveAddenda,
  formatByteSize,
  formatIdentityMode,
  formatProviderMode,
  formatScopeDescription,
  parseByteSizeInput,
} from "./src/settings-ui.ts";
import { createToolSchemaCache } from "./src/tool-schema.ts";
import { fetchKimiUsageSnapshot, getKimiUsageToken } from "./src/usage.ts";
import { buildMoonshotFetchTool, buildMoonshotSearchTool } from "./src/tools/moonshot.ts";

function buildKimiTool(toolName: KimiToolName, state: KimiRuntimeState) {
  const opts = {
    defaultCollapsed: state.config.tools[toolName].default_collapsed,
    registry: state.modelRegistry,
    identityHeaders: state.config.provider.identityHeaders,
  };
  if (toolName === "moonshot_search") {
    return buildMoonshotSearchTool({ ...opts, service: state.config.services.search });
  }
  if (toolName === "moonshot_fetch") {
    return buildMoonshotFetchTool({ ...opts, service: state.config.services.fetch });
  }
  return undefined;
}

// WS-G item 3 (plan PR 7): before claiming a Kimi tool's name, check whether
// another source already provides it. A name we ourselves registered on an
// earlier pass of THIS factory (tracked in state.registeredKimiToolNames, not
// re-derived from pi.getAllTools()'s sourceInfo) is never a collision — only
// a name some OTHER source owns is. On a genuine collision: warn once per
// name (per-factory dedupe, WS-F) and skip both registration and activation,
// so the tool stays off rather than silently shadowing (or being shadowed
// by) the foreign one.
function hasForeignToolNameCollision(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
  toolName: KimiToolName,
): boolean {
  if (state.registeredKimiToolNames?.has(toolName)) return false;
  const collides = pi.getAllTools().some((tool) => tool.name === toolName);
  if (!collides) return false;

  state.warnedDuplicateToolNames ??= new Set();
  if (!state.warnedDuplicateToolNames.has(toolName)) {
    state.warnedDuplicateToolNames.add(toolName);
    console.warn(
      `[kimi-coding] "${toolName}" is already provided by another tool source; ` +
        "skipping registration and leaving it inactive to avoid shadowing it.",
    );
  }
  return true;
}

function registerConfiguredMoonshotTools(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
  options: { updateActiveTools: boolean },
): void {
  const config = state.config;
  const claimedByUs = new Set<KimiToolName>();
  for (const toolName of KIMI_TOOL_NAMES) {
    if (!config.tools[toolName].enabled) continue;
    if (hasForeignToolNameCollision(pi, state, toolName)) continue;
    const tool = buildKimiTool(toolName, state);
    if (!tool) continue;
    pi.registerTool(tool);
    (state.registeredKimiToolNames ??= new Set()).add(toolName);
    claimedByUs.add(toolName);
  }

  if (!options.updateActiveTools) return;

  const activeTools = new Set(pi.getActiveTools());
  for (const toolName of KIMI_TOOL_NAMES) {
    if (config.tools[toolName].enabled && claimedByUs.has(toolName)) {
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
  // The stream closure reads state.resolvedModel live (WS-F), so recompute it
  // here on every reload instead of pushing it into a module-global store.
  state.resolvedModel = resolveKimiModelConfig(
    config.model,
    getKimiModelMetadata(state.modelExtras, KIMI_CODING_MODEL_ID),
  );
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
  const extras = await discoverKimiModelMetadata(token, {
    refreshAccessToken: (rejectedToken) => forceRefreshKimiAuth(state.modelRegistry, rejectedToken),
    identityHeaders: state.config.provider.identityHeaders,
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
    fetchKimiUsageSnapshot({
      token: usageToken ?? undefined,
      registry: state.modelRegistry,
      identityHeaders: state.config.provider.identityHeaders,
    }),
    refreshModelExtras(state, usageToken),
  ]);
  // Only re-register when this factory owns a provider (KimiCode). KimiTools()
  // still refreshes model metadata for the usage display but must never
  // register/unregister a provider (WS-G item 5).
  if (modelsRefreshed && state.registersProvider) await registerKimiProvider(pi, state);
  const usage = usageSnapshot.summary;
  const authSource = resolvedAuth?.source;

  const projectTrusted = isKimiProjectConfigApproved(ctx);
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
        // WS-L (plan PR 6): see formatActiveAddenda's doc (R5) for why this
        // renders identically under KimiTools().
        const addendaLines = formatActiveAddenda(state.config)
          .split("\n")
          .map((line) => truncateToWidth(`  ${line}`, width));
        // WS-G item 4 (plan PR 7): mode/identity/catalog source, computed
        // from state alone (R5 precedent) — renders identically under
        // KimiTools(), which never registers a provider.
        const catalogSource = describeCatalogSource({
          mode: state.config.provider.mode,
          refreshedNow: modelsRefreshed,
          hasMetadata: hasKimiModelMetadata(state.modelExtras),
        });
        const providerLines = [
          `  Mode: ${formatProviderMode(state.config)}`,
          `  Identity: ${formatIdentityMode(state.config)}`,
          `  Catalog: ${catalogSource}`,
        ].map((line) => truncateToWidth(theme.fg("dim", line), width));
        return [
          truncateToWidth(
            theme.fg("accent", theme.bold(`Kimi settings (provider v${PROVIDER_VERSION})`)),
            width,
          ),
          "",
          truncateToWidth(theme.fg("accent", theme.bold("Provider")), width),
          ...providerLines,
          "",
          truncateToWidth(theme.fg("accent", theme.bold("Kimi usage")), width),
          ...usageLines,
          ...authSourceLines,
          "",
          truncateToWidth(theme.fg("accent", theme.bold("Active prompt addendum")), width),
          ...addendaLines,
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

// Mode dispatch (D3 — never inferred from `protocol`): kimi-override clones the
// cached native snapshot onto the openai-completions transport; native installs
// the minimal companion overlay. The two registration bodies live in
// src/provider-override.ts and src/companion.ts respectively.
//
// Every registration unregisters first (I3). Pi's registerProvider merges
// defined fields over the previous registration and preserves omitted ones, so
// registering the minimal native overlay after an override would retain stale
// `models`/`baseUrl`/`refreshModels`. unregister-then-register guarantees a
// clean slate on every mode transition (override→native, native→override,
// project-trust flip, cwd/session change — all route through here after the
// reload refreshes state.config.provider.mode). unregisterProvider is a safe
// no-op when nothing is registered, so the first registration is fine.
//
// Exported for tests/mode-transition.test.ts (the transition mechanism).
export async function registerKimiProvider(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
): Promise<void> {
  if (state.config.provider.mode === "kimi-override") {
    // Snapshot check hoisted ABOVE the unregister: before the first
    // session_start caches a native snapshot there is nothing to clone, so keep
    // the current registration rather than tearing it down and installing
    // nothing (registerKimiOverrideProvider would no-op).
    if (!state.nativeSnapshot) return;
    pi.unregisterProvider(PROVIDER_ID);
    registerKimiOverrideProvider(pi, state);
    return;
  }
  pi.unregisterProvider(PROVIDER_ID);
  registerNativeKimiOverlay(pi, state);
}

// What pi throws from any `pi` method once the extension runtime behind it has
// been retired, which is what a /reload does. Same wording on every version
// this extension supports (0.78.1 through 0.83.0); if it ever changes, the
// worst case is that a reload race gets logged instead of ignored.
const STALE_EXTENSION_RUNTIME_PREFIX = "This extension ctx is stale";

// Deliberately not factory-owned (WS-F): this is a test-observability handle for
// the deferred discovery started by the most recent load, never read on a
// request path, so it carries no request behavior between factories.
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

// WS-A item 4: a second KimiCode()/KimiTools() install against an
// already-installed ExtensionAPI handle is an actionable configuration error,
// not a silent double-registration. Keyed on the `pi` handle itself (not the
// factory instance) so separate `pi` handles / separate agents stay isolated —
// exactly the isolation a duplicate install on the SAME handle would break.
const installedExtensionApis = new WeakSet<ExtensionAPI>();

function claimSingleInstall(pi: ExtensionAPI, factoryName: string): void {
  if (installedExtensionApis.has(pi)) {
    throw new Error(
      "pi-provider-kimi-code is already installed on this Pi extension API handle. " +
        `${factoryName}() must not be invoked more than once for the same ExtensionAPI.`,
    );
  }
  installedExtensionApis.add(pi);
}

function registerKimiSettingsCommand(pi: ExtensionAPI, state: KimiRuntimeState): void {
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
}

export function KimiCode(overrides?: KimiCodeConfigPatch): ExtensionFactory {
  return async (pi: ExtensionAPI) => {
    assertKimiForkCapabilities(piForkCapabilities);
    claimSingleInstall(pi, "KimiCode");
    const cwd = process.cwd();
    const config = loadKimiCodeConfig(
      { cwd, home: os.homedir(), includeProject: false },
      overrides,
    );
    const state: KimiRuntimeState = {
      cwd,
      config,
      resolvedModel: { ...config.model },
      modelExtras: {},
      projectTrusted: false,
      overrides,
      uploadCache: new Map(),
      schemaCache: createToolSchemaCache(),
      // Seed the R2 reasoning-key dialect to the default; the streaming overlay
      // re-derives it per response from the observed inbound wire key.
      reasoningKey: DEFAULT_REASONING_KEY,
      registersProvider: true,
    };
    reloadEffectiveKimiRuntimeConfig(state, cwd, false);
    await registerKimiProvider(pi, state);
    // WS-E: register the provider request/headers hooks once per factory
    // (provider-scoped and idempotent, so they survive mode transitions without
    // re-registration).
    registerKimiProviderHooks(pi, state);
    // WS-E §4.5: early image gate + compression on the input and context events
    // (the overlay backstop in payload.ts remains the fail-closed wire owner).
    registerKimiImageIngestion(pi, state);
    // WS-L (plan PR 6): K3 system-prompt addenda, all off by default. Register
    // only here (not KimiTools()) — KimiTools() layers tools/settings on
    // another provider and must not inject a system prompt.
    registerKimiPromptAddenda(pi, state);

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
      const projectTrusted = isKimiProjectConfigApproved(ctx);
      applyEffectiveKimiRuntimeConfig(pi, state, ctx.cwd, {
        updateActiveTools: true,
        projectTrusted,
      });
      captureNativeSnapshotAndAssert(ctx, state);
      await registerKimiProvider(pi, state);
    });

    registerKimiSettingsCommand(pi, state);

    // Native mode runs zero authenticated network I/O during factory/session
    // start (§6); the kimi-override transport is the only consumer of the
    // discovered catalog (WS-B item 2 / WS-C, C6).
    if (state.config.provider.mode === "kimi-override") {
      startModelDiscovery(pi, state);
    }
  };
}

// WS-G item 5: install the configured Moonshot tools and the /kimi-settings
// command WITHOUT registering (or unregistering) a provider and without running
// model discovery. For hosts that want Kimi's tools/settings layered on top of a
// different active provider. Shares the duplicate-install guard with KimiCode()
// (one install per ExtensionAPI handle); separate handles stay isolated.
export function KimiTools(overrides?: KimiCodeConfigPatch): ExtensionFactory {
  return async (pi: ExtensionAPI) => {
    claimSingleInstall(pi, "KimiTools");
    const cwd = process.cwd();
    const config = loadKimiCodeConfig(
      { cwd, home: os.homedir(), includeProject: false },
      overrides,
    );
    const state: KimiRuntimeState = {
      cwd,
      config,
      resolvedModel: { ...config.model },
      modelExtras: {},
      projectTrusted: false,
      overrides,
      uploadCache: new Map(),
      schemaCache: createToolSchemaCache(),
      reasoningKey: DEFAULT_REASONING_KEY,
      registersProvider: false,
    };
    reloadEffectiveKimiRuntimeConfig(state, cwd, false);
    registerConfiguredMoonshotTools(pi, state, { updateActiveTools: false });

    pi.on("session_start", async (_event, ctx) => {
      // Tools still need the live registry for getProviderAuth (D-A); no
      // provider registration, snapshot capture, or discovery here.
      state.modelRegistry = ctx.modelRegistry;
      const projectTrusted = isKimiProjectConfigApproved(ctx);
      applyEffectiveKimiRuntimeConfig(pi, state, ctx.cwd, {
        updateActiveTools: true,
        projectTrusted,
      });
    });

    registerKimiSettingsCommand(pi, state);
  };
}

export default KimiCode();
