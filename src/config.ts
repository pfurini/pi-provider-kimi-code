import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PROVIDER_ID } from "./constants.ts";
import type { IdentityMode } from "./identity-modes.ts";
import { KIMI_PROMPT_ADDENDA } from "./prompt-addenda.ts";

export const KIMI_TOOL_NAMES = ["moonshot_search", "moonshot_fetch"] as const;

export type KimiToolName = (typeof KIMI_TOOL_NAMES)[number];

export type KimiConfigSource = "runtime" | "env" | "project" | "home" | "default";

export const PI_CONFIG_DIR_NAME = ".pi";

export type KimiInputModality = "text" | "image" | "video";

export interface ModelReasoningEntry {
  effort: string | null;
  enabled: boolean;
}

export type ModelReasoningMap = Record<string, ModelReasoningEntry>;

export interface ModelGeneration {
  temperature?: number;
  topP?: number;
  maxCompletionTokens?: number;
}

export interface ModelConfig {
  input: KimiInputModality[];
  reasoning: boolean;
  reasoningMap: ModelReasoningMap;
  thinkingKeep: "all" | "last" | "none" | null;
  generation: ModelGeneration;
}

export interface KimiResolvedModelConfig extends ModelConfig {
  // Per-request values only (§4.4): buildKimiRequestModelConfig always
  // overwrites both from the request model, so nothing in config.ts ever
  // authors a native context/output default (WS-H — "no key that nothing
  // consumes", DoD — "no native value hardcoded"). Set here only from
  // extras.contextLength when the catalog advertises it (src/models.ts
  // resolveKimiModelConfig).
  contextWindow?: number;
  maxTokens?: number;
  supportsThinkingType?: "only" | "no" | "both";
  supportEfforts?: string[];
  defaultEffort?: string;
}

// "native" (default): the package registers a minimal overlay on Pi's builtin
// kimi-coding provider (api + streamSimple only) and reuses Pi's own models,
// auth, and base URL untouched. "kimi-override": the package snapshots the
// native models once, clones them onto the openai-completions transport at
// /coding/v1, and overlays server-advertised catalog fields. Never inferred
// from `protocol` (D3) — an explicit, deliberate opt-in only.
export type KimiCodeProviderMode = "native" | "kimi-override";

// [services] (WS-G/WS-H, plan PR 7): per-service base URL and auth
// reference for the Moonshot tools. `authRef` is always a *reference* —
// `env:VAR` (read from process.env) or a named Pi credential resolved
// through getProviderAuth(authRef) — never a raw secret value (I4). No
// `apiKey`/`key` field exists on this shape; validateServicesConfig
// actively rejects one.
export type KimiServiceName = "search" | "fetch";

export interface KimiServiceConfig {
  baseUrl?: string;
  authRef?: string;
}

export interface KimiCodeConfig {
  model: ModelConfig;
  tools: Record<KimiToolName, { enabled: boolean; default_collapsed: boolean }>;
  uploads: { thresholdBytes: number };
  // Longest-edge ceiling (px) for the image compression ladder. Applied before
  // the upload threshold, which then acts on the compressed bytes.
  image: { max_edge_px: number };
  provider: { mode: KimiCodeProviderMode; identityHeaders: IdentityMode };
  services: Record<KimiServiceName, KimiServiceConfig>;
  // System-prompt addenda (WS-L, plan PR 6). Keyed by PromptAddendum.id; a
  // present key not enabled explicitly (or absent entirely) means off. Never
  // env-overridable — enablement is a deliberate, file-only opt-in.
  prompts: Record<string, { enabled: boolean }>;
}

export type KimiCodeConfigPatch = Partial<{
  model: Partial<{
    input: unknown;
    reasoning: unknown;
    reasoningMap: unknown;
    thinkingKeep: unknown;
    generation: unknown;
  }>;
  tools: Partial<Record<KimiToolName, Partial<{ enabled: unknown; default_collapsed: unknown }>>>;
  uploads: Partial<{ thresholdBytes: unknown }>;
  image: Partial<{ max_edge_px: unknown }>;
  provider: Partial<{ mode: unknown; identityHeaders: unknown }>;
  services: Partial<Record<KimiServiceName, Partial<{ baseUrl: unknown; authRef: unknown }>>>;
  prompts: Partial<Record<string, Partial<{ enabled: unknown }>>>;
}>;

export interface KimiCodeConfigSources {
  model: {
    input: KimiConfigSource;
    reasoning: KimiConfigSource;
    reasoningMap: KimiConfigSource;
    thinkingKeep: KimiConfigSource;
    generation: {
      temperature: KimiConfigSource;
      topP: KimiConfigSource;
      maxCompletionTokens: KimiConfigSource;
    };
  };
  tools: Record<KimiToolName, { enabled: KimiConfigSource; default_collapsed: KimiConfigSource }>;
  uploads: { thresholdBytes: KimiConfigSource };
  image: { max_edge_px: KimiConfigSource };
  provider: { mode: KimiConfigSource; identityHeaders: KimiConfigSource };
  services: Record<KimiServiceName, { baseUrl: KimiConfigSource; authRef: KimiConfigSource }>;
}

export interface LoadKimiCodeConfigOptions {
  cwd: string;
  home: string;
  env?: NodeJS.ProcessEnv;
  includeProject?: boolean;
  // Defense-in-depth (WS-H, plan PR 7) on top of includeProject's whole-layer
  // gate: when the project layer IS included but this is explicitly false,
  // SENSITIVE_PROJECT_KEYS are stripped from it before merging. Defaults to
  // true (trusted) — today `includeProject: projectTrusted` at the call site
  // (index.ts) means "included" already implies "trusted", so this strip is
  // a no-op belt unless a future caller sets includeProject:true with
  // projectTrusted:false explicitly (see R2).
  projectTrusted?: boolean;
}

export class ConfigError extends Error {
  public readonly configPath: string;
  public readonly pointer?: string;

  constructor(message: string, configPath: string, pointer?: string) {
    super(pointer ? `${configPath}${pointer}: ${message}` : `${configPath}: ${message}`);
    this.name = "ConfigError";
    this.configPath = configPath;
    this.pointer = pointer;
  }
}

function makeDefaultTools(): KimiCodeConfig["tools"] {
  const tools = {} as KimiCodeConfig["tools"];
  for (const name of KIMI_TOOL_NAMES) {
    tools[name] = { enabled: false, default_collapsed: true };
  }
  return tools;
}

// Keeps DEFAULT_KIMI_CODE_CONFIG.prompts in sync with the addendum catalog:
// one { enabled: false } entry per KIMI_PROMPT_ADDENDA id (WS-L "every
// addendum ships OFF until proven").
export function defaultPromptsConfig(): KimiCodeConfig["prompts"] {
  const prompts: KimiCodeConfig["prompts"] = {};
  for (const addendum of KIMI_PROMPT_ADDENDA) {
    // OFF unless the addendum itself carries promotion evidence (D9). The
    // default stays false for anything unproven; see PromptAddendum.rationale.
    prompts[addendum.id] = { enabled: addendum.defaultEnabled === true };
  }
  return prompts;
}

export const DEFAULT_KIMI_CODE_CONFIG: KimiCodeConfig = {
  model: {
    input: ["text", "image"],
    reasoning: true,
    reasoningMap: {
      none: { effort: null, enabled: false },
      off: { effort: null, enabled: false },
      minimal: { effort: "low", enabled: true },
      low: { effort: "low", enabled: true },
      medium: { effort: "high", enabled: true },
      high: { effort: "high", enabled: true },
      xhigh: { effort: "max", enabled: true },
      max: { effort: "max", enabled: true },
    },
    thinkingKeep: "all",
    generation: {},
  },
  tools: makeDefaultTools(),
  uploads: { thresholdBytes: 1048576 },
  image: { max_edge_px: 2000 },
  provider: { mode: "native", identityHeaders: "native" },
  services: { search: {}, fetch: {} },
  prompts: defaultPromptsConfig(),
};

export function getGlobalKimiCodeConfigPath(home: string): string {
  return join(home, PI_CONFIG_DIR_NAME, "providers", PROVIDER_ID, "config.json");
}

export function getProjectKimiCodeConfigPath(cwd: string): string {
  return join(cwd, PI_CONFIG_DIR_NAME, "providers", PROVIDER_ID, "config.json");
}

export function kimiCodeConfigPath(home: string): string {
  return getGlobalKimiCodeConfigPath(home);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfigFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};

  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(
      `failed to read config: ${error instanceof Error ? error.message : String(error)}`,
      path,
    );
  }

  try {
    const parsed = JSON.parse(contents) as unknown;
    if (isRecord(parsed)) return parsed;
    throw new ConfigError("config file must be a JSON object", path);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      path,
    );
  }
}

function readConfigFileQuiet(path: string): Record<string, unknown> {
  try {
    return readConfigFile(path);
  } catch (error) {
    console.error(`[kimi-coding] failed to read config file ${path}:`, error);
    return {};
  }
}

function mergeConfigPatch<T extends Record<string, unknown>>(
  base: T,
  patch: Record<string, unknown>,
): T {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = result[key];
    if (isRecord(current) && isRecord(value)) {
      result[key] = mergeConfigPatch(current, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

function envConfigPatch(env: NodeJS.ProcessEnv): KimiCodeConfigPatch {
  const patch: KimiCodeConfigPatch = {};

  const temp = parseFiniteNumber(env.KIMI_MODEL_TEMPERATURE);
  const topP = parseFiniteNumber(env.KIMI_MODEL_TOP_P);
  const maxCompletionTokens = parsePositiveNumber(env.KIMI_MODEL_MAX_COMPLETION_TOKENS);
  const thinkingKeep = env.KIMI_MODEL_THINKING_KEEP?.trim();
  if (
    temp !== undefined ||
    topP !== undefined ||
    maxCompletionTokens !== undefined ||
    thinkingKeep
  ) {
    patch.model = {
      ...patch.model,
      ...(thinkingKeep ? { thinkingKeep } : {}),
      generation: {
        ...(temp !== undefined ? { temperature: temp } : {}),
        ...(topP !== undefined ? { topP } : {}),
        ...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
      },
    };
  }

  const uploadThreshold = parsePositiveNumber(env.KIMI_CODE_UPLOAD_THRESHOLD_BYTES);
  if (uploadThreshold !== undefined) patch.uploads = { thresholdBytes: uploadThreshold };

  const imageMaxEdge = parsePositiveNumber(env.KIMI_IMAGE_MAX_EDGE_PX);
  if (imageMaxEdge !== undefined) patch.image = { max_edge_px: imageMaxEdge };

  const capabilities = env.KIMI_MODEL_CAPABILITIES;
  if (capabilities) {
    const caps = new Set(
      capabilities
        .split(",")
        .map((cap) => cap.trim().toLowerCase())
        .filter(Boolean),
    );
    patch.model = {
      ...patch.model,
      reasoning: caps.has("thinking") || caps.has("always_thinking"),
      input: caps.has("image_in") ? ["text", "image"] : ["text"],
    };
  }

  return patch;
}

function parsePositiveNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseFiniteNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function fail(configPath: string, pointer: string, message: string): never {
  throw new ConfigError(message, configPath, pointer);
}

function requireRecord(raw: unknown, configPath: string, pointer: string): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  return fail(
    configPath,
    pointer,
    `expected an object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
  );
}

function requirePositiveNumber(raw: unknown, configPath: string, pointer: string): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  return fail(configPath, pointer, `expected a positive number, got ${JSON.stringify(raw)}`);
}

function requireBoolean(raw: unknown, configPath: string, pointer: string): boolean {
  if (typeof raw === "boolean") return raw;
  return fail(configPath, pointer, `expected a boolean, got ${JSON.stringify(raw)}`);
}

function requireProviderMode(
  raw: unknown,
  configPath: string,
  pointer: string,
): KimiCodeProviderMode {
  if (raw === "native" || raw === "kimi-override") return raw;
  return fail(
    configPath,
    pointer,
    `expected "native" | "kimi-override", got ${JSON.stringify(raw)}`,
  );
}

function requireIdentityMode(raw: unknown, configPath: string, pointer: string): IdentityMode {
  if (raw === "native" || raw === "minimal" || raw === "kimi-code-compatible") return raw;
  return fail(
    configPath,
    pointer,
    `expected "native" | "minimal" | "kimi-code-compatible", got ${JSON.stringify(raw)}`,
  );
}

function requireInputArray(raw: unknown, configPath: string, pointer: string): KimiInputModality[] {
  const valid = new Set(["text", "image", "video"]);
  if (!Array.isArray(raw)) return fail(configPath, pointer, `expected an array, got ${typeof raw}`);
  if (raw.length === 0) return fail(configPath, pointer, "expected a non-empty array");
  return raw.map((value, index) => {
    if (typeof value !== "string" || !valid.has(value)) {
      return fail(
        configPath,
        `${pointer}/${index}`,
        `expected one of text, image, video, got ${JSON.stringify(value)}`,
      );
    }
    return value as KimiInputModality;
  });
}

function requireReasoningMap(raw: unknown, configPath: string, pointer: string): ModelReasoningMap {
  const record = requireRecord(raw, configPath, pointer);
  const result: ModelReasoningMap = {};
  for (const [key, value] of Object.entries(record)) {
    const entryPointer = `${pointer}/${key}`;
    const entry = requireRecord(value, configPath, entryPointer);
    result[key] = {
      effort:
        entry.effort === null || typeof entry.effort === "string"
          ? entry.effort
          : fail(configPath, `${entryPointer}/effort`, "expected a string or null"),
      enabled: requireBoolean(entry.enabled, configPath, `${entryPointer}/enabled`),
    };
  }
  return result;
}

function requireThinkingKeep(
  raw: unknown,
  configPath: string,
  pointer: string,
): ModelConfig["thinkingKeep"] {
  if (raw === null || raw === "all" || raw === "last" || raw === "none") return raw;
  return fail(
    configPath,
    pointer,
    `expected "all" | "last" | "none" | null, got ${JSON.stringify(raw)}`,
  );
}

function requireGeneration(raw: unknown, configPath: string, pointer: string): ModelGeneration {
  const record = requireRecord(raw, configPath, pointer);
  const result: ModelGeneration = {};
  const knownKeys = ["temperature", "topP", "maxCompletionTokens"] as const;
  for (const key of knownKeys) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      fail(configPath, `${pointer}/${key}`, `expected a number, got ${JSON.stringify(value)}`);
    }
    result[key] = value;
  }
  return result;
}

function validateModelConfig(raw: unknown, configPath: string, pointer: string): ModelConfig {
  const model = requireRecord(raw, configPath, pointer);
  return {
    input: requireInputArray(model.input, configPath, `${pointer}/input`),
    reasoning: requireBoolean(model.reasoning, configPath, `${pointer}/reasoning`),
    reasoningMap: requireReasoningMap(model.reasoningMap, configPath, `${pointer}/reasoningMap`),
    thinkingKeep: requireThinkingKeep(model.thinkingKeep, configPath, `${pointer}/thinkingKeep`),
    generation: requireGeneration(model.generation, configPath, `${pointer}/generation`),
  };
}

function validateToolsConfig(
  raw: unknown,
  configPath: string,
  pointer: string,
): KimiCodeConfig["tools"] {
  const tools = requireRecord(raw, configPath, pointer);
  const result = {} as KimiCodeConfig["tools"];
  for (const name of KIMI_TOOL_NAMES) {
    const tool = requireRecord(tools[name], configPath, `${pointer}/${name}`);
    result[name] = {
      enabled: requireBoolean(tool.enabled, configPath, `${pointer}/${name}/enabled`),
      default_collapsed: requireBoolean(
        tool.default_collapsed,
        configPath,
        `${pointer}/${name}/default_collapsed`,
      ),
    };
  }
  return result;
}

export function validateKimiCodeConfig(
  raw: unknown,
  configPath = "<kimi-code-config>",
): KimiCodeConfig {
  const config = requireRecord(raw, configPath, "");
  return {
    model: validateModelConfig(config.model, configPath, "/model"),
    tools: validateToolsConfig(config.tools, configPath, "/tools"),
    uploads: {
      thresholdBytes: requirePositiveNumber(
        requireRecord(config.uploads, configPath, "/uploads").thresholdBytes,
        configPath,
        "/uploads/thresholdBytes",
      ),
    },
    image: {
      max_edge_px: requirePositiveNumber(
        requireRecord(config.image, configPath, "/image").max_edge_px,
        configPath,
        "/image/max_edge_px",
      ),
    },
    provider: validateProviderConfig(config.provider, configPath, "/provider"),
    // Migration: a config predating `services` (or one that omits it)
    // defaults to both services empty (no baseUrl/authRef override).
    services: validateServicesConfig(
      config.services ?? { search: {}, fetch: {} },
      configPath,
      "/services",
    ),
    // Migration: a config predating `prompts` (or one that omits it) defaults
    // to all-off, mirroring the provider.identityHeaders precedent above.
    // Unknown addendum ids are accepted and preserved (forward-compat) —
    // buildKimiPromptAddendum iterates the catalog, not the config keys, so an
    // unrecognized id is simply never applied.
    prompts: validatePromptsConfig(
      config.prompts ?? defaultPromptsConfig(),
      configPath,
      "/prompts",
    ),
  };
}

const KIMI_SERVICE_NAMES = ["search", "fetch"] as const satisfies readonly KimiServiceName[];

function requireOptionalNonEmptyString(
  raw: unknown,
  configPath: string,
  pointer: string,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.length > 0) return raw;
  return fail(configPath, pointer, `expected a non-empty string, got ${JSON.stringify(raw)}`);
}

function validateServicesConfig(
  raw: unknown,
  configPath: string,
  pointer: string,
): KimiCodeConfig["services"] {
  const services = requireRecord(raw, configPath, pointer);
  const result = {} as KimiCodeConfig["services"];
  for (const name of KIMI_SERVICE_NAMES) {
    const entryPointer = `${pointer}/${name}`;
    const service = requireRecord(services[name] ?? {}, configPath, entryPointer);
    // I4: raw service API keys must never be persisted — an `apiKey`/`key`
    // field is rejected outright, naming `authRef` (env:VAR or a named Pi
    // credential) as the only supported way to point at a credential.
    for (const rejectedKey of ["apiKey", "key"] as const) {
      if (Object.hasOwn(service, rejectedKey)) {
        fail(
          configPath,
          `${entryPointer}/${rejectedKey}`,
          "raw service API keys are not supported; use `authRef` " +
            '("env:VAR" or a named Pi credential) instead',
        );
      }
    }
    const entry: KimiServiceConfig = {};
    const baseUrl = requireOptionalNonEmptyString(
      service.baseUrl,
      configPath,
      `${entryPointer}/baseUrl`,
    );
    if (baseUrl !== undefined) entry.baseUrl = baseUrl;
    const authRef = requireOptionalNonEmptyString(
      service.authRef,
      configPath,
      `${entryPointer}/authRef`,
    );
    if (authRef !== undefined) entry.authRef = authRef;
    result[name] = entry;
  }
  return result;
}

function validatePromptsConfig(
  raw: unknown,
  configPath: string,
  pointer: string,
): KimiCodeConfig["prompts"] {
  const record = requireRecord(raw, configPath, pointer);
  const result: KimiCodeConfig["prompts"] = {};
  for (const [id, value] of Object.entries(record)) {
    const entryPointer = `${pointer}/${id}`;
    const entry = requireRecord(value, configPath, entryPointer);
    result[id] = { enabled: requireBoolean(entry.enabled, configPath, `${entryPointer}/enabled`) };
  }
  return result;
}

function validateProviderConfig(
  raw: unknown,
  configPath: string,
  pointer: string,
): KimiCodeConfig["provider"] {
  const provider = requireRecord(raw, configPath, pointer);
  return {
    mode: requireProviderMode(provider.mode, configPath, `${pointer}/mode`),
    // Migration: a config predating identityHeaders (or one that simply omits
    // it) defaults to native. A present-but-unknown value still fails with the
    // /provider/identityHeaders pointer.
    identityHeaders: requireIdentityMode(
      provider.identityHeaders ?? "native",
      configPath,
      `${pointer}/identityHeaders`,
    ),
  };
}

function hasPath(config: Record<string, unknown>, path: readonly string[]): boolean {
  let current: unknown = config;
  for (const key of path) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return false;
    current = current[key];
  }
  return true;
}

function sourceForPath(
  layers: Array<{ source: KimiConfigSource; config: Record<string, unknown> }>,
  path: readonly string[],
): KimiConfigSource {
  for (let i = layers.length - 1; i >= 0; i--) {
    if (hasPath(layers[i].config, path)) return layers[i].source;
  }
  return "default";
}

function buildSources(
  layers: Array<{ source: KimiConfigSource; config: Record<string, unknown> }>,
): KimiCodeConfigSources {
  const tools = {} as KimiCodeConfigSources["tools"];
  for (const name of KIMI_TOOL_NAMES) {
    tools[name] = {
      enabled: sourceForPath(layers, ["tools", name, "enabled"]),
      default_collapsed: sourceForPath(layers, ["tools", name, "default_collapsed"]),
    };
  }
  return {
    model: {
      input: sourceForPath(layers, ["model", "input"]),
      reasoning: sourceForPath(layers, ["model", "reasoning"]),
      reasoningMap: sourceForPath(layers, ["model", "reasoningMap"]),
      thinkingKeep: sourceForPath(layers, ["model", "thinkingKeep"]),
      generation: {
        temperature: sourceForPath(layers, ["model", "generation", "temperature"]),
        topP: sourceForPath(layers, ["model", "generation", "topP"]),
        maxCompletionTokens: sourceForPath(layers, ["model", "generation", "maxCompletionTokens"]),
      },
    },
    tools,
    uploads: { thresholdBytes: sourceForPath(layers, ["uploads", "thresholdBytes"]) },
    image: { max_edge_px: sourceForPath(layers, ["image", "max_edge_px"]) },
    provider: {
      mode: sourceForPath(layers, ["provider", "mode"]),
      identityHeaders: sourceForPath(layers, ["provider", "identityHeaders"]),
    },
    services: {
      search: {
        baseUrl: sourceForPath(layers, ["services", "search", "baseUrl"]),
        authRef: sourceForPath(layers, ["services", "search", "authRef"]),
      },
      fetch: {
        baseUrl: sourceForPath(layers, ["services", "fetch", "baseUrl"]),
        authRef: sourceForPath(layers, ["services", "fetch", "authRef"]),
      },
    },
  };
}

// Sensitive project-config paths (WS-H, plan PR 7): a project config cannot
// set the provider mode/identity or per-service endpoints/auth before trust.
// mode = provider.mode; headers/identity = provider.identityHeaders;
// endpoints = the new injectable services.*.baseUrl; authRef included
// defensively (R2).
export const SENSITIVE_PROJECT_KEYS: readonly (readonly string[])[] = [
  ["provider", "mode"],
  ["provider", "identityHeaders"],
  ["services", "search", "baseUrl"],
  ["services", "fetch", "baseUrl"],
  ["services", "search", "authRef"],
  ["services", "fetch", "authRef"],
];

function deletePath(
  config: Record<string, unknown>,
  path: readonly string[],
): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined || !Object.hasOwn(config, head)) return config;
  if (rest.length === 0) {
    const next = { ...config };
    delete next[head];
    return next;
  }
  const child = config[head];
  if (!isRecord(child)) return config;
  return { ...config, [head]: deletePath(child, rest) };
}

// Strips every SENSITIVE_PROJECT_KEYS path from an untrusted project layer.
// Belt-and-suspenders on top of the primary guarantee (the whole project
// layer is omitted while untrusted, includeProject: projectTrusted at the
// call site) — makes the per-key contract explicit and independently
// testable even if the whole-layer gate is ever relaxed (R2).
export function stripSensitiveProjectConfig(
  projectConfig: Record<string, unknown>,
): Record<string, unknown> {
  let result = projectConfig;
  for (const path of SENSITIVE_PROJECT_KEYS) {
    result = deletePath(result, path);
  }
  return result;
}

function loadLayers(
  options: LoadKimiCodeConfigOptions,
): Array<{ source: KimiConfigSource; config: Record<string, unknown> }> {
  const layers: Array<{ source: KimiConfigSource; config: Record<string, unknown> }> = [
    { source: "home", config: readConfigFile(getGlobalKimiCodeConfigPath(options.home)) },
  ];
  if (options.includeProject !== false) {
    const projectTrusted = options.projectTrusted ?? true;
    let projectConfig = readConfigFile(getProjectKimiCodeConfigPath(options.cwd));
    if (!projectTrusted) projectConfig = stripSensitiveProjectConfig(projectConfig);
    layers.push({ source: "project", config: projectConfig });
  }
  layers.push({
    source: "env",
    config: envConfigPatch(options.env ?? process.env) as Record<string, unknown>,
  });
  return layers;
}

// D10: kimi_datasource was removed in favor of the official Kimi datasource MCP
// plugin. validateToolsConfig only reads KIMI_TOOL_NAMES, so a lingering
// `tools.kimi_datasource` key is silently ignored and the config still loads —
// but warn once so users know their key is a no-op and where the tool went. The
// dedupe is process-global (not per file/path): the notice is documentation, not
// a per-reload diagnostic, and config reloads on every settings change.
let datasourceMigrationNoticeShown = false;

function warnDatasourceRemovedOnce(merged: Record<string, unknown>): void {
  const tools = merged.tools;
  if (!isRecord(tools) || !Object.hasOwn(tools, "kimi_datasource")) return;
  if (datasourceMigrationNoticeShown) return;
  datasourceMigrationNoticeShown = true;
  console.warn(
    "[kimi-coding] The built-in kimi_datasource tool has been removed; its " +
      "`tools.kimi_datasource` config key is ignored. Install the official Kimi " +
      "datasource MCP plugin to keep those datasource APIs.",
  );
}

// Legacy `protocol` migration (§7 WS-H, plan PR 7): `protocol` chose a base
// URL only; that role now belongs to `provider.mode` ("kimi-override" selects
// the openai-completions transport at /coding/v1, "native" reuses Pi's own
// kimi-coding provider untouched). Never inferred (D3) — a config that still
// carries `protocol` in a file is warned once and the key is simply ignored
// (config stays valid); a caller that passes `protocol` programmatically
// (KimiCode({ protocol }) or loadKimiCodeConfig's overrides argument) gets a
// hard validation error instead, since that is a code change under the
// caller's direct control, not a stale file a warning can defer.
export const LEGACY_PROTOCOL_MIGRATION_MESSAGE =
  'The `protocol` config key has been removed. Use `provider.mode: "kimi-override"` to select ' +
  "the openai-completions transport at /coding/v1 (or leave `provider.mode` unset for native " +
  "mode, which reuses Pi's own kimi-coding provider).";

// Process-global one-time dedupe, mirroring warnDatasourceRemovedOnce above:
// the notice is documentation, not a per-reload diagnostic.
let protocolMigrationNoticeShown = false;

function warnLegacyProtocolOnce(merged: Record<string, unknown>): void {
  if (!Object.hasOwn(merged, "protocol")) return;
  if (protocolMigrationNoticeShown) return;
  protocolMigrationNoticeShown = true;
  console.warn(`[kimi-coding] ${LEGACY_PROTOCOL_MIGRATION_MESSAGE}`);
}

export function loadKimiCodeConfig(
  options: LoadKimiCodeConfigOptions,
  overrides?: KimiCodeConfigPatch,
): KimiCodeConfig {
  if (overrides && Object.hasOwn(overrides, "protocol")) {
    throw new ConfigError(LEGACY_PROTOCOL_MIGRATION_MESSAGE, "<programmatic>");
  }
  let merged = clone(DEFAULT_KIMI_CODE_CONFIG) as unknown as Record<string, unknown>;
  for (const layer of loadLayers(options)) {
    merged = mergeConfigPatch(merged, layer.config);
  }
  // Checked on the file+env merge, before overrides are applied: overrides
  // never legitimately carry `protocol` (guarded above), so this only ever
  // catches a file layer in practice (envConfigPatch no longer reads
  // KIMI_CODE_PROTOCOL into `protocol` at all).
  warnLegacyProtocolOnce(merged);
  if (overrides) {
    merged = mergeConfigPatch(merged, overrides as Record<string, unknown>);
  }
  warnDatasourceRemovedOnce(merged);
  return validateKimiCodeConfig(merged);
}

export function loadKimiCodeConfigSources(
  options: LoadKimiCodeConfigOptions,
): KimiCodeConfigSources {
  return buildSources(loadLayers(options));
}

export function ensureKimiCodeConfig(pathOrHome: string): boolean {
  const path = pathOrHome.endsWith(".json") ? pathOrHome : getGlobalKimiCodeConfigPath(pathOrHome);
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(DEFAULT_KIMI_CODE_CONFIG, null, 2)}\n`, "utf8");
  return true;
}

export function loadProjectKimiCodeConfig(cwd: string): KimiCodeConfig {
  return validateKimiCodeConfig(
    mergeConfigPatch(
      clone(DEFAULT_KIMI_CODE_CONFIG) as unknown as Record<string, unknown>,
      readConfigFileQuiet(getProjectKimiCodeConfigPath(cwd)),
    ),
  );
}

export function loadHomeKimiCodeConfig(home: string): KimiCodeConfig {
  return validateKimiCodeConfig(
    mergeConfigPatch(
      clone(DEFAULT_KIMI_CODE_CONFIG) as unknown as Record<string, unknown>,
      readConfigFileQuiet(getGlobalKimiCodeConfigPath(home)),
    ),
  );
}

export function saveProjectKimiCodeConfig(cwd: string, config: KimiCodeConfig): void {
  saveKimiCodeConfigFile(getProjectKimiCodeConfigPath(cwd), config);
}

export function saveHomeKimiCodeConfig(home: string, config: KimiCodeConfig): void {
  saveKimiCodeConfigFile(getGlobalKimiCodeConfigPath(home), config);
}

function saveKimiCodeConfigFile(path: string, config: KimiCodeConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(validateKimiCodeConfig(config, path), null, 2)}\n`, "utf8");
}
