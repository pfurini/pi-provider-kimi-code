import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ConfigError,
  DEFAULT_KIMI_CODE_CONFIG,
  KIMI_TOOL_NAMES,
  LEGACY_PROTOCOL_MIGRATION_MESSAGE,
  ensureKimiCodeConfig,
  getGlobalKimiCodeConfigPath,
  getProjectKimiCodeConfigPath,
  loadHomeKimiCodeConfig,
  loadKimiCodeConfig,
  loadKimiCodeConfigSources,
  loadProjectKimiCodeConfig,
  saveHomeKimiCodeConfig,
  saveProjectKimiCodeConfig,
  validateKimiCodeConfig,
  type KimiCodeConfig,
} from "../src/config.ts";
import { KIMI_PROMPT_ADDENDA } from "../src/prompt-addenda.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

function config(overrides: Partial<KimiCodeConfig> = {}): KimiCodeConfig {
  return {
    ...DEFAULT_KIMI_CODE_CONFIG,
    ...overrides,
    model: { ...DEFAULT_KIMI_CODE_CONFIG.model, ...overrides.model },
    tools: { ...DEFAULT_KIMI_CODE_CONFIG.tools, ...overrides.tools },
    uploads: { ...DEFAULT_KIMI_CODE_CONFIG.uploads, ...overrides.uploads },
  };
}

describe("loadKimiCodeConfig", () => {
  it("returns defaults when no config files exist", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    assert.deepEqual(loadKimiCodeConfig({ cwd, home, env: {} }), DEFAULT_KIMI_CODE_CONFIG);
  });

  it("maps Pi thinking levels to the K3 effort aliases documented by Kimi", () => {
    assert.deepEqual(DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap.max, {
      effort: "max",
      enabled: true,
    });
    assert.deepEqual(DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap.xhigh, {
      effort: "max",
      enabled: true,
    });
    assert.deepEqual(DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap.medium, {
      effort: "high",
      enabled: true,
    });
  });

  it("merges home, project, env layers with the overrides argument applied last", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      image: { max_edge_px: 1600 },
      tools: { moonshot_search: { enabled: true } },
    });
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      image: { max_edge_px: 2400 },
      tools: { moonshot_search: { default_collapsed: false } },
    });

    // WS-F: the overrides argument is the sole override channel (no more
    // process-global runtimeOverride) and is applied after every layer,
    // beating the env layer's 32000.
    const loaded = loadKimiCodeConfig(
      {
        cwd,
        home,
        env: { KIMI_MODEL_MAX_COMPLETION_TOKENS: "32000" },
      },
      { model: { generation: { maxCompletionTokens: 64000 } } },
    );

    assert.equal(loaded.image.max_edge_px, 2400);
    assert.equal(loaded.model.generation.maxCompletionTokens, 64000);
    assert.equal(loaded.tools.moonshot_search.enabled, true);
    assert.equal(loaded.tools.moonshot_search.default_collapsed, false);
  });

  it("reports effective field sources", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      tools: { moonshot_search: { enabled: true, default_collapsed: false } },
    });
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      tools: { moonshot_fetch: { enabled: false } },
    });

    const sources = loadKimiCodeConfigSources({
      cwd,
      home,
      env: { KIMI_MODEL_MAX_COMPLETION_TOKENS: "32000" },
    });

    assert.equal(sources.tools.moonshot_search.enabled, "home");
    assert.equal(sources.tools.moonshot_fetch.enabled, "project");
    assert.equal(sources.model.generation.maxCompletionTokens, "env");
    // WS-F removed the process-global "runtime" layer; the overrides argument
    // is not a tracked source, so an unset field reports "default".
    assert.equal(sources.uploads.thresholdBytes, "default");
    assert.equal(sources.tools.moonshot_search.default_collapsed, "home");
  });

  it("maps KIMI_MODEL_* env vars into config", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {
        KIMI_MODEL_TEMPERATURE: "0.2",
        KIMI_MODEL_TOP_P: "0.8",
        KIMI_MODEL_MAX_COMPLETION_TOKENS: "12345",
        KIMI_MODEL_THINKING_KEEP: "last",
        KIMI_CODE_UPLOAD_THRESHOLD_BYTES: "4096",
        KIMI_IMAGE_MAX_EDGE_PX: "1024",
      },
    });

    assert.deepEqual(loaded.model.generation, {
      temperature: 0.2,
      topP: 0.8,
      maxCompletionTokens: 12345,
    });
    assert.equal(loaded.model.thinkingKeep, "last");
    assert.equal(loaded.uploads.thresholdBytes, 4096);
    assert.equal(loaded.image.max_edge_px, 1024);
  });

  it("no longer maps KIMI_MODEL_MAX_CONTEXT_SIZE into config (global context override removed)", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: { KIMI_MODEL_MAX_CONTEXT_SIZE: "512000" },
    });

    assert.equal(Object.hasOwn(loaded.model, "contextWindow"), false);
  });

  it("defaults image.max_edge_px to 2000 when unset", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });
    assert.equal(loaded.image.max_edge_px, 2000);
  });

  it("throws ConfigError with a JSON pointer for invalid merged config", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      model: { reasoning: "yes" },
    });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) => error instanceof ConfigError && error.pointer === "/model/reasoning",
    );
  });

  it("throws on malformed JSON config files", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    const path = getGlobalKimiCodeConfigPath(home);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{", "utf8");

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) => error instanceof ConfigError && error.message.includes("invalid JSON"),
    );
  });
});

describe("provider.mode", () => {
  it("defaults to native when no config is present", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(loaded.provider.mode, "native");
  });

  it("accepts kimi-override from home config and round-trips it", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { provider: { mode: "kimi-override" } });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(loaded.provider.mode, "kimi-override");
  });

  it("a config file present but omitting provider.mode still defaults to native (WS-H migration: missing mode ⇒ native)", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { uploads: { thresholdBytes: 4096 } });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(loaded.provider.mode, "native");
    assert.equal(loaded.uploads.thresholdBytes, 4096);
  });

  it("throws ConfigError with pointer /provider/mode on an unknown mode", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { provider: { mode: "bogus" } });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.pointer === "/provider/mode" &&
        error.message.includes("native") &&
        error.message.includes("kimi-override"),
    );
  });

  it("is overridable via a KimiCode() patch", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    const loaded = loadKimiCodeConfig(
      { cwd, home, env: {} },
      { provider: { mode: "kimi-override" } },
    );

    assert.equal(loaded.provider.mode, "kimi-override");
  });
});

describe("provider.identityHeaders", () => {
  it("defaults to native when unset", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(loaded.provider.identityHeaders, "native");
  });

  it("round-trips native | minimal | kimi-code-compatible from home config", () => {
    for (const mode of ["native", "minimal", "kimi-code-compatible"] as const) {
      const cwd = tempDir("kimi-config-cwd");
      const home = tempDir("kimi-config-home");
      writeJson(getGlobalKimiCodeConfigPath(home), { provider: { identityHeaders: mode } });

      const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

      assert.equal(loaded.provider.identityHeaders, mode);
    }
  });

  it("throws ConfigError with pointer /provider/identityHeaders on an unknown value", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { provider: { identityHeaders: "bogus" } });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError && error.pointer === "/provider/identityHeaders",
    );
  });
});

describe("global context/output overrides removed (plan PR 7, WS-H)", () => {
  it("DEFAULT_KIMI_CODE_CONFIG.model has no contextWindow or maxTokens", () => {
    assert.equal(Object.hasOwn(DEFAULT_KIMI_CODE_CONFIG.model, "contextWindow"), false);
    assert.equal(Object.hasOwn(DEFAULT_KIMI_CODE_CONFIG.model, "maxTokens"), false);
  });

  it("ignores model.contextWindow / model.maxTokens set in a config file (stray key, loads fine)", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      model: { contextWindow: 999999, maxTokens: 999 },
    });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(Object.hasOwn(loaded.model, "contextWindow"), false);
    assert.equal(Object.hasOwn(loaded.model, "maxTokens"), false);
  });
});

describe("legacy protocol migration (plan PR 7)", () => {
  it("loads a home config carrying `protocol`, drops the key, and warns once naming provider.mode", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { protocol: "anthropic" });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let loaded: KimiCodeConfig;
    try {
      loaded = loadKimiCodeConfig({ cwd, home, env: {} });
      // Second load with the key still present must stay silent (process-global
      // one-time dedupe, mirroring warnDatasourceRemovedOnce).
      loadKimiCodeConfig({ cwd, home, env: {} });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(Object.hasOwn(loaded, "protocol"), false);
    assert.equal(warnings.length, 1, "the notice fires exactly once across two loads");
    assert.match(warnings[0]!, /protocol/);
    assert.match(warnings[0]!, /provider\.mode.*kimi-override/s);
  });

  it("also drops+ignores `protocol` from a trusted project config file (same code path, process-global dedupe)", () => {
    // The dedupe flag is process-global (like warnDatasourceRemovedOnce), so
    // this only asserts a *second* trigger — via the project-layer path this
    // time, a different config entirely — does not add another warning; the
    // home-file test above already proves the first-ever trigger warns with
    // the right content. Together they cover both file layers.
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getProjectKimiCodeConfigPath(cwd), { protocol: "openai" });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let loaded: KimiCodeConfig;
    try {
      loaded = loadKimiCodeConfig({ cwd, home, env: {} });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(Object.hasOwn(loaded, "protocol"), false);
    assert.equal(warnings.length, 0, "the process-global notice already fired in an earlier test");
  });

  it("throws ConfigError for a programmatic {protocol} override, with the same migration message", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }, { protocol: "anthropic" } as never),
      (error: unknown) =>
        error instanceof ConfigError && error.message.includes(LEGACY_PROTOCOL_MIGRATION_MESSAGE),
    );
  });

  it("ignores a stray `protocol` key when validating an already-merged config object", () => {
    const loaded = validateKimiCodeConfig({
      ...DEFAULT_KIMI_CODE_CONFIG,
      protocol: "openai",
    });

    assert.equal(Object.hasOwn(loaded, "protocol"), false);
  });
});

describe("prompts config (WS-L, plan PR 6)", () => {
  it("loads the shipped defaults when the config file omits prompts (migration-tolerant)", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { uploads: { thresholdBytes: 2048 } });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    // The point of this test is MIGRATION TOLERANCE - an old config file with
    // no `prompts` section must still load and get whatever the catalog ships.
    // It deliberately does NOT assert every entry is false: since 2026-08-08 an
    // addendum may ship promoted (defaultEnabled), and pinning "all off" here
    // would make promotion look like a regression in a test about migration.
    assert.deepEqual(loaded.prompts, DEFAULT_KIMI_CODE_CONFIG.prompts);
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      assert.equal(loaded.prompts[addendum.id]?.enabled, addendum.defaultEnabled === true);
    }
  });

  it("round-trips prompts.<id>.enabled = true from a home config", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    const [firstId] = Object.keys(DEFAULT_KIMI_CODE_CONFIG.prompts);
    writeJson(getGlobalKimiCodeConfigPath(home), {
      prompts: { [firstId]: { enabled: true } },
    });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(loaded.prompts[firstId]?.enabled, true);
  });

  it("preserves an unknown prompts key rather than rejecting it", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      prompts: { "future-x": { enabled: true } },
    });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.equal(loaded.prompts["future-x"]?.enabled, true);
  });

  it("throws ConfigError with pointer /prompts/<id>/enabled on a malformed value", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      prompts: { "some-addendum": { enabled: "yes" } },
    });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError && error.pointer === "/prompts/some-addendum/enabled",
    );
  });
});

describe("validateKimiCodeConfig", () => {
  it("accepts complete config and skips null generation values", () => {
    const loaded = validateKimiCodeConfig(
      config({
        model: { ...DEFAULT_KIMI_CODE_CONFIG.model, generation: { temperature: null as never } },
      }),
    );

    assert.deepEqual(loaded.model.generation, {});
  });

  it("preserves all known tools", () => {
    const loaded = validateKimiCodeConfig(DEFAULT_KIMI_CODE_CONFIG);

    assert.deepEqual(Object.keys(loaded.tools).sort(), [...KIMI_TOOL_NAMES].sort());
  });
});

describe("layer config file helpers", () => {
  it("bootstraps config file when missing", () => {
    const home = tempDir("kimi-config-home");
    const path = getGlobalKimiCodeConfigPath(home);

    assert.equal(ensureKimiCodeConfig(home), true);
    assert.equal(ensureKimiCodeConfig(home), false);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), DEFAULT_KIMI_CODE_CONFIG);
  });

  it("loads and saves home config", () => {
    const home = tempDir("kimi-config-home");
    const next = config({
      model: { ...DEFAULT_KIMI_CODE_CONFIG.model, thinkingKeep: "last" },
    });

    saveHomeKimiCodeConfig(home, next);

    assert.deepEqual(loadHomeKimiCodeConfig(home), next);
  });

  it("loads and saves project config", () => {
    const cwd = tempDir("kimi-config-cwd");
    const next = config({ uploads: { thresholdBytes: 2048 } });

    saveProjectKimiCodeConfig(cwd, next);

    assert.deepEqual(loadProjectKimiCodeConfig(cwd), next);
  });
});

describe("services config (WS-G/WS-H, plan PR 7)", () => {
  it("defaults to both services empty", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.deepEqual(loaded.services, { search: {}, fetch: {} });
    assert.deepEqual(DEFAULT_KIMI_CODE_CONFIG.services, { search: {}, fetch: {} });
  });

  it("round-trips baseUrl and authRef from a home config", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      services: {
        search: { baseUrl: "https://x/", authRef: "env:MY_KEY" },
        fetch: { authRef: "other-provider" },
      },
    });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.deepEqual(loaded.services.search, { baseUrl: "https://x/", authRef: "env:MY_KEY" });
    assert.deepEqual(loaded.services.fetch, { authRef: "other-provider" });
  });

  it("reports effective field sources for services", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      services: { search: { baseUrl: "https://x/" } },
    });
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      services: { fetch: { authRef: "env:F" } },
    });

    const sources = loadKimiCodeConfigSources({ cwd, home, env: {} });

    assert.equal(sources.services.search.baseUrl, "home");
    assert.equal(sources.services.search.authRef, "default");
    assert.equal(sources.services.fetch.authRef, "project");
    assert.equal(sources.services.fetch.baseUrl, "default");
  });

  it("throws ConfigError with pointer /services/search/baseUrl on a non-string baseUrl", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { services: { search: { baseUrl: 5 } } });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError && error.pointer === "/services/search/baseUrl",
    );
  });

  it("throws ConfigError with pointer /services/fetch/authRef on a non-string authRef", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { services: { fetch: { authRef: true } } });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError && error.pointer === "/services/fetch/authRef",
    );
  });

  it("I4 guard: rejects a raw apiKey field, naming authRef in the error", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      services: { search: { apiKey: "sk-should-not-be-here" } },
    });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.pointer === "/services/search/apiKey" &&
        error.message.includes("authRef"),
    );
  });

  it("I4 guard: rejects a raw key field too, naming authRef in the error", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      services: { fetch: { key: "sk-should-not-be-here" } },
    });

    assert.throws(
      () => loadKimiCodeConfig({ cwd, home, env: {} }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.pointer === "/services/fetch/key" &&
        error.message.includes("authRef"),
    );
  });

  it("migration-tolerant: a config predating `services` still loads with empty defaults", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getGlobalKimiCodeConfigPath(home), { uploads: { thresholdBytes: 2048 } });

    const loaded = loadKimiCodeConfig({ cwd, home, env: {} });

    assert.deepEqual(loaded.services, { search: {}, fetch: {} });
  });
});

describe("sensitive project keys (WS-H, plan PR 7)", () => {
  // The primary guarantee is the whole-layer gate (includeProject:
  // projectTrusted, exercised in tests/extension-registration.test.ts —
  // "does not read project config before/without project trust"). This
  // describes the per-key defense-in-depth belt directly: an
  // included-but-untrusted project layer (projectTrusted: false) must still
  // leave every sensitive key at its home/default value, one assertion per
  // key; the same project layer, trusted, takes effect.
  function writeSensitiveProjectConfig(cwd: string): void {
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      provider: { mode: "kimi-override", identityHeaders: "kimi-code-compatible" },
      services: {
        search: { baseUrl: "https://untrusted-search.example/" },
        fetch: { baseUrl: "https://untrusted-fetch.example/" },
      },
    });
  }

  it("provider.mode: untrusted project value never takes effect", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeSensitiveProjectConfig(cwd);

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: false,
    });

    assert.equal(loaded.provider.mode, DEFAULT_KIMI_CODE_CONFIG.provider.mode);
  });

  it("provider.identityHeaders: untrusted project value never takes effect", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeSensitiveProjectConfig(cwd);

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: false,
    });

    assert.equal(
      loaded.provider.identityHeaders,
      DEFAULT_KIMI_CODE_CONFIG.provider.identityHeaders,
    );
  });

  it("services.search.baseUrl: untrusted project value never takes effect", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeSensitiveProjectConfig(cwd);

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: false,
    });

    assert.equal(loaded.services.search.baseUrl, undefined);
  });

  it("services.fetch.baseUrl: untrusted project value never takes effect", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeSensitiveProjectConfig(cwd);

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: false,
    });

    assert.equal(loaded.services.fetch.baseUrl, undefined);
  });

  it("services.*.authRef: untrusted project value never takes effect (defensive, R2)", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      services: { search: { authRef: "env:UNTRUSTED" }, fetch: { authRef: "untrusted-provider" } },
    });

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: false,
    });

    assert.equal(loaded.services.search.authRef, undefined);
    assert.equal(loaded.services.fetch.authRef, undefined);
  });

  it("the same project config, trusted, takes effect for every sensitive key", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeSensitiveProjectConfig(cwd);

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: true,
    });

    assert.equal(loaded.provider.mode, "kimi-override");
    assert.equal(loaded.provider.identityHeaders, "kimi-code-compatible");
    assert.equal(loaded.services.search.baseUrl, "https://untrusted-search.example/");
    assert.equal(loaded.services.fetch.baseUrl, "https://untrusted-fetch.example/");
  });

  it("an untrusted project layer still contributes its non-sensitive keys (strip is targeted, not whole-layer)", () => {
    const cwd = tempDir("kimi-config-cwd");
    const home = tempDir("kimi-config-home");
    writeJson(getProjectKimiCodeConfigPath(cwd), {
      uploads: { thresholdBytes: 4096 },
      provider: { mode: "kimi-override" },
    });

    const loaded = loadKimiCodeConfig({
      cwd,
      home,
      env: {},
      includeProject: true,
      projectTrusted: false,
    });

    assert.equal(loaded.uploads.thresholdBytes, 4096);
    assert.equal(loaded.provider.mode, DEFAULT_KIMI_CODE_CONFIG.provider.mode);
  });
});
