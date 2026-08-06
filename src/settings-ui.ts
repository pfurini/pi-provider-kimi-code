import os from "node:os";
import { relative } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { SettingsListTheme } from "@earendil-works/pi-tui";

import {
  type KimiCodeConfig,
  type KimiCodeConfigSources,
  type KimiCodeProviderMode,
  KIMI_TOOL_NAMES,
  type KimiToolName,
  getGlobalKimiCodeConfigPath,
  getProjectKimiCodeConfigPath,
} from "./config.ts";
import { PROVIDER_VERSION } from "./constants.ts";
import type { IdentityMode } from "./identity-modes.ts";
import type { KimiOAuthExtras } from "./models.ts";
import { KIMI_PROMPT_ADDENDA, type PromptAddendum } from "./prompt-addenda.ts";

export type KimiConfigScope = "project" | "home";

export function moonshotStatus(config: KimiCodeConfig): string {
  return KIMI_TOOL_NAMES.map((toolName) => {
    const tool = config.tools[toolName];
    const enabled = tool.enabled ? "enabled" : "disabled";
    const collapsed = tool.default_collapsed ? "collapsed" : "expanded";
    return `${toolName}: ${enabled}, default ${collapsed}`;
  }).join("\n");
}

export function toggleEnabled(config: KimiCodeConfig, toolName: KimiToolName): KimiCodeConfig {
  return {
    ...config,
    tools: {
      ...config.tools,
      [toolName]: {
        ...config.tools[toolName],
        enabled: !config.tools[toolName].enabled,
      },
    },
  };
}

export function toggleCollapsed(config: KimiCodeConfig, toolName: KimiToolName): KimiCodeConfig {
  return {
    ...config,
    tools: {
      ...config.tools,
      [toolName]: {
        ...config.tools[toolName],
        default_collapsed: !config.tools[toolName].default_collapsed,
      },
    },
  };
}

export function setUploadThreshold(config: KimiCodeConfig, thresholdBytes: number): KimiCodeConfig {
  return { ...config, uploads: { ...config.uploads, thresholdBytes } };
}

// Computed from config alone (R5, WS-L / plan PR 6): no provider or
// before_agent_start handler is consulted, so /kimi-settings renders this
// identically under KimiCode() and KimiTools() (the latter never registers
// registerKimiPromptAddenda).
export function formatActiveAddenda(
  config: KimiCodeConfig,
  catalog: readonly PromptAddendum[] = KIMI_PROMPT_ADDENDA,
): string {
  const lines = catalog
    .filter((addendum) => config.prompts[addendum.id]?.enabled === true)
    .map((addendum) => `- ${addendum.id} v${addendum.version} (enabled)`);
  return lines.length > 0 ? lines.join("\n") : "none";
}

// WS-G item 4 (plan PR 7): the transport dispatch value, verbatim — the same
// string provider.mode accepts/stores. Superseded `protocol` entirely
// (removed, plan PR 7 Slice A); no Protocol: line remains anywhere in this
// module.
export function formatProviderMode(config: KimiCodeConfig): KimiCodeProviderMode {
  return config.provider.mode;
}

// WS-G item 4: the D5 identity-header mode, verbatim.
export function formatIdentityMode(config: KimiCodeConfig): IdentityMode {
  return config.provider.identityHeaders;
}

// WS-G item 4: computed from state alone (native mode, or override +
// modelsRefreshed/hasKimiModelMetadata already available to the caller) —
// no provider call, so it renders identically under KimiTools() (R5,
// mirroring formatActiveAddenda's precedent). native mode never runs
// override catalog discovery, so it is always "native" regardless of
// refresh/metadata state; kimi-override reports "live" when this /kimi-
// settings open actually refreshed the catalog, "cached" when it didn't but
// a prior catalog is still held, and falls back to "native" (the pure
// baseline clone, §6) when override has no catalog at all yet.
export function describeCatalogSource(state: {
  mode: KimiCodeProviderMode;
  refreshedNow: boolean;
  hasMetadata: boolean;
}): "native" | "live" | "cached" {
  if (state.mode === "native") return "native";
  if (state.refreshedNow) return "live";
  if (state.hasMetadata) return "cached";
  return "native";
}

export function buildKimiMainTitle(
  config: KimiCodeConfig,
  extras: KimiOAuthExtras,
  sources: KimiCodeConfigSources,
): string {
  const modelName = extras.modelDisplay || "kimi-for-coding";
  return [
    `Kimi settings (provider v${PROVIDER_VERSION})`,
    "",
    `Model: ${modelName}`,
    `Mode: ${formatProviderMode(config)} (${sources.provider.mode})`,
    `Identity: ${formatIdentityMode(config)} (${sources.provider.identityHeaders})`,
    `Upload threshold: ${formatByteSize(config.uploads.thresholdBytes)} (${sources.uploads.thresholdBytes})`,
    "",
    "Effective tools:",
    ...KIMI_TOOL_NAMES.map((toolName) => {
      const enabled = config.tools[toolName].enabled ? "enabled" : "disabled";
      return `- ${toolName}: ${enabled} (${sources.tools[toolName].enabled})`;
    }),
  ].join("\n");
}

export function buildConfigScopeTitle(
  scope: KimiConfigScope,
  config: KimiCodeConfig,
  filePath: string,
): string {
  return [
    `Edit ${scope} config`,
    `File: ${filePath}`,
    "",
    formatUploadThresholdStatus(config),
    "",
    moonshotStatus(config),
  ].join("\n");
}

export function buildSettingsTheme(theme: Theme): SettingsListTheme {
  return {
    label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
    value: (text: string, selected: boolean) =>
      selected ? theme.bold(theme.fg("accent", text)) : theme.fg("muted", text),
    description: (text: string) => theme.fg("dim", text),
    cursor: theme.fg("accent", "> "),
    hint: (text: string) => theme.fg("dim", text),
  };
}

export function formatScopeDescription(
  scope: KimiConfigScope,
  cwd: string,
  home = os.homedir(),
): string {
  const filePath =
    scope === "project" ? getProjectKimiCodeConfigPath(cwd) : getGlobalKimiCodeConfigPath(home);
  const displayPath = scope === "home" ? homeRelative(filePath, home) : relative(cwd, filePath);
  return `Writes to the ${scope} config file: ${displayPath}`;
}

export function homeRelative(filePath: string, home = os.homedir()): string {
  const normalizedHome = home.replace(/[\\/]+$/, "");
  if (filePath === normalizedHome) return "~";

  const slashPrefix = `${normalizedHome}/`;
  if (filePath.startsWith(slashPrefix)) return `~/${filePath.slice(slashPrefix.length)}`;

  const backslashPrefix = `${normalizedHome}\\`;
  if (filePath.startsWith(backslashPrefix)) return `~\\${filePath.slice(backslashPrefix.length)}`;

  return filePath;
}

export function toolMenuItem(config: KimiCodeConfig, toolName: KimiToolName): string {
  return `${toolName} -> ${formatToolStatus(config, toolName)}`;
}

export function uploadThresholdMenuItem(config: KimiCodeConfig): string {
  return `Upload threshold -> ${formatByteSize(config.uploads.thresholdBytes)}`;
}

export function formatByteSize(bytes: number): string {
  const units = [
    { suffix: "GiB", size: 1024 ** 3 },
    { suffix: "MiB", size: 1024 ** 2 },
    { suffix: "KiB", size: 1024 },
  ];
  for (const unit of units) {
    if (bytes >= unit.size && bytes % unit.size === 0) {
      return `${bytes / unit.size} ${unit.suffix}`;
    }
  }
  for (const unit of units) {
    if (bytes >= unit.size) {
      return `${(bytes / unit.size).toFixed(2).replace(/\.00$/, "")} ${unit.suffix}`;
    }
  }
  return `${bytes} B`;
}

export function parseByteSizeInput(input: string): number | undefined {
  const match = input.trim().match(/^(\d+(?:\.\d+)?)\s*(b|bytes?|kib|kb|mib|mb|gib|gb)?$/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = (match[2] ?? "mib").toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    byte: 1,
    bytes: 1,
    kib: 1024,
    kb: 1000,
    mib: 1024 ** 2,
    mb: 1000 ** 2,
    gib: 1024 ** 3,
    gb: 1000 ** 3,
  };
  const multiplier = multipliers[unit];
  if (!multiplier) return undefined;
  const bytes = Math.round(value * multiplier);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function formatUploadThresholdStatus(config: KimiCodeConfig): string {
  return `upload threshold: ${formatByteSize(config.uploads.thresholdBytes)}`;
}

export function formatToolStatus(config: KimiCodeConfig, toolName: KimiToolName): string {
  const tool = config.tools[toolName];
  const enabled = tool.enabled ? "enabled" : "disabled";
  const collapsed = tool.default_collapsed ? "default collapsed" : "default expanded";
  return `${enabled}, ${collapsed}`;
}
