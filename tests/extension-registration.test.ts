import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ProviderConfig,
  RegisteredCommand,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SettingsList } from "@earendil-works/pi-tui";
import {
  DEFAULT_KIMI_CODE_CONFIG,
  KIMI_TOOL_NAMES,
  getProjectKimiCodeConfigPath,
} from "../src/config.ts";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { PROVIDER_ID } from "../src/constants.ts";
import registerKimiCodeExtension, { KimiCode, kimiModelDiscoverySettled } from "../index.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

// Fake ModelRegistry.getProviderAuth stand-ins (plan PR 3): the package no
// longer reads auth.json itself, so tests that used to seed a stored
// credential for the package's own reader now inject a fake registry through
// ctx.modelRegistry instead — mirroring the fork's getProviderAuth contract
// (resolve.js) rather than Pi's real store.
//
// WS-C (plan PR 8): /kimi-settings now also calls modelRegistry.refresh() to
// drive the catalog. In native mode (the default for these fakes' tests)
// the registered provider carries no refreshModels, so a real refresh()
// would no-op anyway — this stub just needs to resolve without throwing.
async function fakeRefreshResult() {
  return { aborted: false, errors: new Map<string, Error>() };
}

function fakeApiKeyRegistry(apiKey: string) {
  return {
    async getProviderAuth() {
      return { auth: { apiKey }, source: "KIMI_API_KEY" };
    },
    refresh: fakeRefreshResult,
  };
}

// Models the fork's forced-refresh short-circuit (resolve.js:74-118): a
// forced call only rotates when rejectedAccessToken still matches the
// current token; a bare (non-forced) call always returns the current token
// as an OAuth bearer.
function fakeForcedRefreshOAuthRegistry(initialToken: string, refreshedToken: string) {
  let token = initialToken;
  return {
    async getProviderAuth(
      _provider: string,
      options?: { forceOAuthRefresh?: boolean; rejectedAccessToken?: string },
    ) {
      if (options?.forceOAuthRefresh && options.rejectedAccessToken === token) {
        token = refreshedToken;
      }
      return { auth: { headers: { Authorization: `Bearer ${token}` } }, source: "OAuth" };
    },
    refresh: fakeRefreshResult,
  };
}

// Model discovery is deliberately not awaited by the extension factory, so the
// assertions that care about discovered metadata have to wait for it. Waiting
// also keeps a background request from outliving the test that stubbed fetch.
async function loadKimiExtension(pi: ExtensionAPI): Promise<void> {
  await registerKimiCodeExtension(pi);
  await kimiModelDiscoverySettled();
}

async function withCwd<T>(cwd: string, fn: () => T | Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  const originalHome = process.env.HOME;
  process.chdir(cwd);
  process.env.HOME = cwd;
  try {
    return await fn();
  } finally {
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
  }
}

async function withAgentDir<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
  const originalDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await fn();
  } finally {
    if (originalDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalDir;
    }
  }
}

function writeProjectTrust(agentDir: string, cwd: string, trusted = true): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "trust.json"),
    JSON.stringify({ [realpathSync(cwd)]: trusted }),
    "utf8",
  );
}

const testPiCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  const cleanups = testPiCleanups.splice(0).reverse();
  for (const cleanup of cleanups) await cleanup();
});

function makePi() {
  const tools: ToolDefinition[] = [];
  const providers: string[] = [];
  const providerConfigs = new Map<string, ProviderConfig>();
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const eventHandlers = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => Promise<void> | void>
  >();
  let activeTools: string[] = [];
  let providerRegistrationError: Error | undefined;
  const pi = {
    registerProvider(name: string, config: ProviderConfig) {
      if (providerRegistrationError) {
        const error = providerRegistrationError;
        providerRegistrationError = undefined;
        throw error;
      }
      providers.push(name);
      providerConfigs.set(name, config);
    },
    unregisterProvider(name: string) {
      const index = providers.lastIndexOf(name);
      if (index >= 0) providers.splice(index, 1);
      providerConfigs.delete(name);
    },
    registerTool(tool: ToolDefinition) {
      const index = tools.findIndex((registered) => registered.name === tool.name);
      if (index === -1) {
        tools.push(tool);
      } else {
        tools[index] = tool;
      }
    },
    registerCommand(name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) {
      commands.set(name, command);
    },
    on(eventName: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
      const handlers = eventHandlers.get(eventName) ?? [];
      handlers.push(handler);
      eventHandlers.set(eventName, handlers);
    },
    getActiveTools() {
      return activeTools;
    },
    setActiveTools(toolNames: string[]) {
      activeTools = [...toolNames];
    },
    getAllTools() {
      return tools.map((tool) => ({
        name: tool.name,
        sourceInfo: {
          path: "kimi",
          source: "pi-provider-kimi-code",
          scope: "user",
          origin: "package",
        },
      }));
    },
  } as unknown as ExtensionAPI;
  const emit = async (eventName: string, event: unknown, ctx: unknown) => {
    for (const handler of eventHandlers.get(eventName) ?? []) {
      await handler(event, ctx);
    }
  };
  testPiCleanups.push(() =>
    emit("session_shutdown", { type: "session_shutdown", reason: "exit" }, {}),
  );
  return {
    commands,
    pi,
    providers,
    providerConfigs,
    tools,
    emit,
    getActiveTools: () => activeTools,
    setActiveTools: (toolNames: string[]) => {
      activeTools = [...toolNames];
    },
    // pi throws out of registerProvider when the extension runtime behind the
    // captured `pi` handle is gone, which is how a mid-flight /reload reaches
    // the deferred discovery.
    failNextProviderRegistration: (error: Error) => {
      providerRegistrationError = error;
    },
  };
}

function mockTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

type TestSettingItem = {
  id: string;
  label?: string;
  currentValue: string;
  values?: string[];
  submenu?: (currentValue: string, done: (selectedValue?: string) => void) => SettingsList;
};

type SettingsOperation = (list: SettingsList, done: () => void) => void;

async function runSettingsHandler(
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>,
  ctx: ExtensionCommandContext,
  operation: SettingsOperation,
): Promise<void> {
  const customCtx = {
    ...ctx,
    ui: {
      ...ctx.ui,
      custom: async (
        factory: (tui: unknown, theme: Theme, keybindings: unknown, done: () => void) => unknown,
      ) => {
        let resolveCustom: (() => void) | undefined;
        let doneCalled = false;
        const done = () => {
          doneCalled = true;
          if (resolveCustom) resolveCustom();
        };
        const component = factory(undefined, mockTheme(), undefined, done);
        operation(component as SettingsList, done);
        return new Promise<void>((resolve) => {
          resolveCustom = resolve;
          if (doneCalled) resolve();
        });
      },
    },
  } as unknown as ExtensionCommandContext;

  await handler("", customCtx);
}

describe("extension tool registration", () => {
  it("loads the extension module against installed Pi package exports", () => {
    assert.equal(typeof registerKimiCodeExtension, "function");
  });

  it("does not register Moonshot tools when config is missing", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const { commands, pi, providers, tools } = makePi();

    await withCwd(cwd, () => loadKimiExtension(pi));

    assert.deepEqual(providers, ["kimi-coding"]);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [],
    );
    assert.ok(commands.has("kimi-settings"));
  });

  it("does not register dynamic Kimi identity headers as pi config values", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const { pi, providerConfigs } = makePi();

    await withCwd(cwd, () => loadKimiExtension(pi));

    assert.equal(providerConfigs.get("kimi-coding")?.headers, undefined);
  });

  it("does not read project config before project trust is active", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const home = tempDir("kimi-extension-home");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        tools: {
          moonshot_search: { enabled: true },
        },
      }),
      "utf8",
    );
    const { emit, pi, tools } = makePi();

    await withCwd(cwd, async () => {
      process.env.HOME = home;
      await loadKimiExtension(pi);
      await emit("session_start", { reason: "startup" }, { cwd, isProjectTrusted: () => false });
    });

    assert.deepEqual(
      tools.map((tool) => tool.name),
      [],
    );
  });

  it("falls back to trusted project config when Pi has no project trust API", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const home = tempDir("kimi-extension-home");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        tools: {
          moonshot_search: { enabled: true },
        },
      }),
      "utf8",
    );
    const { emit, pi, tools } = makePi();

    await withCwd(cwd, async () => {
      process.env.HOME = home;
      await loadKimiExtension(pi);
      await emit("session_start", { reason: "startup" }, { cwd });
    });

    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["moonshot_search"],
    );
  });

  it("registers only enabled Moonshot tools after project trust is active", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const home = tempDir("kimi-extension-home");
    const agentDir = tempDir("kimi-extension-agent");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        tools: {
          moonshot_search: { enabled: true, default_collapsed: false },
          moonshot_fetch: { enabled: false },
        },
      }),
      "utf8",
    );
    const { emit, pi, tools } = makePi();

    writeProjectTrust(agentDir, cwd);
    await withAgentDir(agentDir, () =>
      withCwd(cwd, async () => {
        process.env.HOME = home;
        await loadKimiExtension(pi);
        await emit("session_start", { reason: "startup" }, { cwd, isProjectTrusted: () => true });
      }),
    );

    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["moonshot_search"],
    );
    const component = tools[0].renderResult!(
      {
        content: [{ type: "text", text: "full json" }],
        details: [{ title: "Example", url: "https://example.com", snippet: "Summary" }],
      },
      { expanded: false, isPartial: false },
      undefined as never,
      undefined as never,
    );
    assert.match(component.render(80).join("\n"), /https:\/\/example.com/);
  });

  it("requires TUI mode for /kimi-settings", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const { commands, pi } = makePi();
    const notifications: Array<{ message: string; level?: string }> = [];

    await withCwd(cwd, () => loadKimiExtension(pi));
    const kimiCommand = commands.get("kimi-settings");
    assert.ok(kimiCommand);

    await kimiCommand.handler("", {
      cwd,
      mode: "batch",
      ui: {
        notify: (message: string, level?: string) => {
          notifications.push({ message, level });
        },
      },
    } as unknown as ExtensionCommandContext);

    assert.deepEqual(notifications, [
      { message: "/kimi-settings requires TUI mode", level: "error" },
    ]);
  });

  it("shows effective tool sources in /kimi-settings", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        tools: {
          moonshot_search: { enabled: true },
        },
      }),
      "utf8",
    );
    const { commands, pi } = makePi();
    const originalFetch = globalThis.fetch;
    const originalKimiApiKey = process.env.KIMI_API_KEY;
    process.env.KIMI_API_KEY = "test-key";
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      let items: TestSettingItem[] = [];
      let rendered = "";
      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: { notify: () => {} },
          reload: async () => {},
          modelRegistry: fakeApiKeyRegistry("test-key"),
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          items = (list as unknown as { items: TestSettingItem[] }).items;
          rendered = list.render(80).join("\n");
          done();
        },
      );

      assert.match(
        rendered,
        /^Kimi settings \(provider v\d+\.\d+\.\d+\)\n\nProvider\n {2}Mode: native\n {2}Identity: native\n {2}Catalog: native\n\nKimi usage\n {2}Current week\n\s+0% used/m,
      );
      // fakeApiKeyRegistry resolves source: "KIMI_API_KEY" — distinct from
      // the "OAuth" source used by the dedicated auth-source-label test, so
      // together they prove the label tracks the resolved AuthResult.source
      // rather than a hardcoded string (WS-D item 2).
      assert.match(rendered, /Auth source: KIMI_API_KEY/);
      assert.deepEqual(
        items
          .filter((i) => i.id === "moonshot_search" || i.id === "moonshot_fetch")
          .map((i) => [i.id, i.label]),
        [
          ["moonshot_search", "Search tool"],
          ["moonshot_fetch", "Fetch tool"],
        ],
      );
      assert.equal(
        items.find((i) => i.id === "moonshot_search")?.currentValue,
        "enabled without preview",
      );
      assert.equal(items.find((i) => i.id === "moonshot_fetch")?.currentValue, "disabled");
      assert.equal(items.find((i) => i.id === "scope")?.currentValue, "project");
      assert.equal(
        items.some((i) => i.id === "moonshot_search:enabled"),
        false,
      );

      const moonshotSearch = items.find((i) => i.id === "moonshot_search");
      assert.ok(moonshotSearch?.submenu);
      const submenu = moonshotSearch.submenu(moonshotSearch.currentValue, () => {});
      const submenuItems = (submenu as unknown as { items: TestSettingItem[] }).items;
      assert.deepEqual(
        submenuItems.map((i) => [i.id, i.label, i.currentValue]),
        [
          ["moonshot_search:enabled", "Enabled", "true"],
          ["moonshot_search:collapsed", "Show preview", "false"],
        ],
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKimiApiKey === undefined) {
        delete process.env.KIMI_API_KEY;
      } else {
        process.env.KIMI_API_KEY = originalKimiApiKey;
      }
    }
  });

  it("displays the resolved auth-source label in /kimi-settings (plan PR 3, WS-D item 2)", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const { commands, pi } = makePi();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      let rendered = "";
      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: { notify: () => {} },
          reload: async () => {},
          modelRegistry: fakeForcedRefreshOAuthRegistry("stale-access", "fresh-access"),
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          rendered = list.render(80).join("\n");
          done();
        },
      );

      assert.match(rendered, /Auth source: OAuth/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("resolves auth on settings open without forcing an OAuth refresh (WS-G item 4, plan PR 7)", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const { commands, pi } = makePi();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const authCalls: Array<{ forceOAuthRefresh?: boolean }> = [];
    const registry = {
      async getProviderAuth(_provider: string, options?: { forceOAuthRefresh?: boolean }) {
        authCalls.push({ forceOAuthRefresh: options?.forceOAuthRefresh });
        return { auth: { headers: { Authorization: "Bearer tok" } }, source: "OAuth" };
      },
      refresh: fakeRefreshResult,
    };

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: { notify: () => {} },
          reload: async () => {},
          modelRegistry: registry,
        } as unknown as ExtensionCommandContext,
        (_list, done) => done(),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.ok(authCalls.length > 0, "expected at least one getProviderAuth call on settings open");
    for (const call of authCalls) {
      assert.notEqual(
        call.forceOAuthRefresh,
        true,
        "settings open must never force an OAuth refresh",
      );
    }
  });

  it("does not read project config in /kimi-settings when project is untrusted", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const home = tempDir("kimi-extension-home");
    const projectConfigPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(projectConfigPath, ".."), { recursive: true });
    writeFileSync(
      projectConfigPath,
      JSON.stringify({ tools: { moonshot_search: { enabled: true } } }),
      "utf8",
    );
    const { commands, pi } = makePi();
    const originalFetch = globalThis.fetch;
    const originalKimiApiKey = process.env.KIMI_API_KEY;
    const originalHome = process.env.HOME;
    const originalCwd = process.cwd();
    process.env.KIMI_API_KEY = "test-key";
    process.env.HOME = home;
    process.chdir(cwd);
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    try {
      await loadKimiExtension(pi);
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      let items: TestSettingItem[] = [];
      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          isProjectTrusted: () => false,
          ui: { notify: () => {} },
          reload: async () => {},
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          items = (list as unknown as { items: TestSettingItem[] }).items;
          done();
        },
      );

      const scopeItem = items.find((i) => i.id === "scope");
      assert.deepEqual(scopeItem?.values, ["home"]);
      assert.equal(items.find((i) => i.id === "moonshot_search")?.currentValue, "disabled");
    } finally {
      globalThis.fetch = originalFetch;
      process.chdir(originalCwd);
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      if (originalKimiApiKey === undefined) {
        delete process.env.KIMI_API_KEY;
      } else {
        process.env.KIMI_API_KEY = originalKimiApiKey;
      }
    }
  });

  it("refreshes Kimi usage OAuth token once on 401", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const { commands, pi } = makePi();
    const notifications: string[] = [];
    const originalFetch = globalThis.fetch;
    const usageTokens: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/coding/v1/usages")) {
        const headers = init?.headers as Record<string, string> | undefined;
        usageTokens.push(String(headers?.Authorization ?? ""));
        if (usageTokens.length === 1) return new Response("expired", { status: 401 });
        return new Response(
          JSON.stringify({
            usage: { limit: 100, remaining: 99 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      let rendered = "";
      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: {
            notify: (message: string) => {
              notifications.push(message);
            },
          },
          reload: async () => {},
          modelRegistry: fakeForcedRefreshOAuthRegistry("stale-access", "fresh-access"),
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          rendered = list.render(80).join("\n");
          done();
        },
      );

      assert.match(rendered, /Current week\n  ▌\s+1% used/);
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.deepEqual(usageTokens, ["Bearer stale-access", "Bearer fresh-access"]);
    assert.deepEqual(notifications, []);
  });

  it("writes upload threshold from /kimi-settings", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(configPath, JSON.stringify(DEFAULT_KIMI_CODE_CONFIG), "utf8");
    const { commands, pi } = makePi();
    const notifications: string[] = [];
    const originalFetch = globalThis.fetch;
    const originalKimiApiKey = process.env.KIMI_API_KEY;
    process.env.KIMI_API_KEY = "test-key";
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: {
            notify: (message: string) => {
              notifications.push(message);
            },
          },
          reload: async () => {},
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          const onChange = (list as unknown as { onChange: (id: string, value: string) => void })
            .onChange;
          onChange("uploadThreshold", "2 MiB");
          done();
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKimiApiKey === undefined) {
        delete process.env.KIMI_API_KEY;
      } else {
        process.env.KIMI_API_KEY = originalKimiApiKey;
      }
    }

    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      ...DEFAULT_KIMI_CODE_CONFIG,
      uploads: { thresholdBytes: 2097152 },
    });
    assert.deepEqual(notifications, []);
  });

  it("preserves trusted project config when saving home scope from /kimi-settings", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const home = tempDir("kimi-extension-home");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({ tools: { moonshot_search: { enabled: true } } }),
      "utf8",
    );
    const { commands, getActiveTools, pi } = makePi();
    const originalFetch = globalThis.fetch;
    const originalKimiApiKey = process.env.KIMI_API_KEY;
    const originalHome = process.env.HOME;
    process.env.KIMI_API_KEY = "test-key";
    process.env.HOME = home;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ usage: { limit: 100, remaining: 100 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: { notify: () => {} },
          reload: async () => {},
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          const onChange = (list as unknown as { onChange: (id: string, value: string) => void })
            .onChange;
          onChange("scope", "home");
          onChange("uploadThreshold", "2 MiB");
          done();
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      if (originalKimiApiKey === undefined) {
        delete process.env.KIMI_API_KEY;
      } else {
        process.env.KIMI_API_KEY = originalKimiApiKey;
      }
    }

    assert.deepEqual(getActiveTools(), ["moonshot_search"]);
  });

  it("writes project config and updates active tools from /kimi-settings", async () => {
    const cwd = tempDir("kimi-extension-cwd");
    const configPath = getProjectKimiCodeConfigPath(cwd);
    mkdirSync(join(configPath, ".."), { recursive: true });
    writeFileSync(configPath, JSON.stringify(DEFAULT_KIMI_CODE_CONFIG), "utf8");
    const { commands, getActiveTools, pi, setActiveTools, tools } = makePi();
    setActiveTools(["shell", "moonshot_fetch"]);
    const notifications: string[] = [];
    const originalFetch = globalThis.fetch;
    const originalKimiApiKey = process.env.KIMI_API_KEY;
    process.env.KIMI_API_KEY = "test-key";
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          user: { membership: { level: "LEVEL_INTERMEDIATE" } },
          usage: { limit: 100, remaining: 80 },
          limits: [{ detail: { limit: 200, used: 50 } }],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );

    try {
      await withCwd(cwd, () => loadKimiExtension(pi));
      const kimiCommand = commands.get("kimi-settings");
      assert.ok(kimiCommand);

      await runSettingsHandler(
        kimiCommand.handler,
        {
          cwd,
          mode: "tui",
          ui: {
            notify: (message: string) => {
              notifications.push(message);
            },
          },
          reload: async () => {},
        } as unknown as ExtensionCommandContext,
        (list, done) => {
          const onChange = (list as unknown as { onChange: (id: string, value: string) => void })
            .onChange;
          onChange("moonshot_search:enabled", "true");
          onChange("moonshot_fetch:collapsed", "true");
          done();
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKimiApiKey === undefined) {
        delete process.env.KIMI_API_KEY;
      } else {
        process.env.KIMI_API_KEY = originalKimiApiKey;
      }
    }

    assert.deepEqual(notifications, []);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      ...DEFAULT_KIMI_CODE_CONFIG,
      tools: Object.fromEntries(
        KIMI_TOOL_NAMES.map((name) => [
          name,
          name === "moonshot_search"
            ? { enabled: true, default_collapsed: true }
            : name === "moonshot_fetch"
              ? { enabled: false, default_collapsed: false }
              : { enabled: false, default_collapsed: true },
        ]),
      ),
    });
    assert.deepEqual(getActiveTools(), ["shell", "moonshot_search"]);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["moonshot_search"],
    );
  });
});

describe("kimi-override mode (plan PR 2, C6)", () => {
  const NATIVE_MODEL_IDS = ["k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"];

  // ctx.modelRegistry is not part of makePi()'s mock ExtensionAPI (Pi wires
  // it only on the real event context); a real native snapshot lets
  // registerKimiOverrideProvider's session_start branch run for real.
  // getProviderAuth optionally resolves a bearer (plan PR 3); refresh() is a
  // minimal two-phase stand-in for the fork's Models.refresh
  // (model-runtime.ts) — offline restore, then online if allowNetwork — just
  // enough fidelity to drive the registered provider's own refreshModels
  // (src/catalog.ts createKimiRefreshModels) and mirror the composer's
  // getModels() update back into providerConfigs (WS-C, plan PR 8), so a
  // test can exercise the session_start-triggered catalog refresh instead of
  // it short-circuiting on "no credentials".
  function nativeModelRegistryCtx(
    cwd: string,
    bearer: string | undefined,
    providerConfigs: Map<string, ProviderConfig>,
  ) {
    const nativeModels = kimiCodingProvider().getModels();
    const credential = bearer
      ? { type: "oauth" as const, access: bearer, refresh: "r", expires: Date.now() + 1e6 }
      : undefined;
    return {
      cwd,
      // Real ExtensionContext always carries ui (non-optional); the other mocks
      // in this file include it, so match them — a bound state.notify fires
      // during the catalog refresh below (src/catalog.ts).
      ui: { notify: () => {} },
      modelRegistry: {
        getProvider: (id: string) =>
          id === PROVIDER_ID ? { getModels: () => nativeModels } : undefined,
        getProviderAuth: async () =>
          bearer
            ? { auth: { headers: { Authorization: `Bearer ${bearer}` } }, source: "OAuth" }
            : undefined,
        refresh: async (options?: { allowNetwork?: boolean; force?: boolean }) => {
          const config = providerConfigs.get(PROVIDER_ID) as
            | (ProviderConfig & {
                refreshModels?: (context: unknown) => Promise<ProviderConfig["models"]>;
              })
            | undefined;
          if (!config?.refreshModels) return { aborted: false, errors: new Map<string, Error>() };
          const phase = async (allowNetwork: boolean) =>
            config.refreshModels!({
              credential,
              stored: undefined,
              publish: async () => true,
              allowNetwork,
              force: allowNetwork ? options?.force : undefined,
              signal: new AbortController().signal,
            });
          config.models = await phase(false);
          if (options?.allowNetwork) config.models = await phase(true);
          providerConfigs.set(PROVIDER_ID, config);
          return { aborted: false, errors: new Map<string, Error>() };
        },
      },
    };
  }

  it("registers openai-completions clones at /coding/v1 with deferredToolsMode:kimi, offline", async () => {
    const cwd = tempDir("kimi-override-cwd");
    const { pi, providerConfigs, emit } = makePi();

    await withCwd(cwd, async () => {
      await KimiCode({ provider: { mode: "kimi-override" } })(pi);
      await emit(
        "session_start",
        { reason: "startup" },
        nativeModelRegistryCtx(cwd, undefined, providerConfigs),
      );
    });

    const provider = providerConfigs.get(PROVIDER_ID);
    assert.equal(provider?.api, "openai-completions");
    assert.ok(provider?.baseUrl?.endsWith("/coding/v1"), `baseUrl ${provider?.baseUrl}`);
    assert.equal(provider?.oauth, undefined, "override mode registers no oauth (E1)");
    assert.equal(provider?.apiKey, undefined, "override mode registers no apiKey (E1)");

    const models = provider?.models ?? [];
    assert.deepEqual(models.map((model) => model.id).sort(), [...NATIVE_MODEL_IDS].sort());
    for (const model of models) {
      assert.equal(model.api, "openai-completions");
      assert.ok(model.baseUrl?.endsWith("/coding/v1"));
      assert.equal(
        (model.compat as { deferredToolsMode?: string } | undefined)?.deferredToolsMode,
        "kimi",
      );
    }
  });

  it("catalog discovery failure never degrades the baseline: registration proceeds with the pure native clone", async () => {
    const cwd = tempDir("kimi-override-cwd");
    const { pi, providerConfigs, emit } = makePi();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("network unreachable");
    };

    try {
      await withCwd(cwd, async () => {
        await KimiCode({ provider: { mode: "kimi-override" } })(pi);
        await kimiModelDiscoverySettled();
        // A bearer lets session_start's discovery re-attempt (index.ts,
        // plan PR 3) actually reach the network — proving this test
        // exercises the network-unreachable catch path, not a short-circuit
        // on missing credentials.
        await emit(
          "session_start",
          { reason: "startup" },
          nativeModelRegistryCtx(cwd, "oauth-token", providerConfigs),
        );
        // session_start's re-triggered discovery (index.ts) is fire-and-forget
        // from the handler's own perspective — wait for it explicitly.
        await kimiModelDiscoverySettled();
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.ok(fetchCalls > 0, "expected discovery to actually attempt a network request");

    const models = providerConfigs.get(PROVIDER_ID)?.models ?? [];
    assert.deepEqual(models.map((model) => model.id).sort(), [...NATIVE_MODEL_IDS].sort());
  });

  it("session_start's re-triggered discovery actually reaches and re-registers the catalog (plan PR 3)", async () => {
    const cwd = tempDir("kimi-override-cwd");
    const { pi, providerConfigs, emit } = makePi();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "kimi-for-coding", display_name: "Discovered Kimi", context_length: 999999 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    try {
      await withCwd(cwd, async () => {
        await KimiCode({ provider: { mode: "kimi-override" } })(pi);
        await kimiModelDiscoverySettled();
        await emit(
          "session_start",
          { reason: "startup" },
          nativeModelRegistryCtx(cwd, "oauth-token", providerConfigs),
        );
        await kimiModelDiscoverySettled();
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const models = providerConfigs.get(PROVIDER_ID)?.models ?? [];
    const discovered = models.find((model) => model.id === "kimi-for-coding") as
      | { name?: string; contextWindow?: number }
      | undefined;
    assert.equal(discovered?.name, "Discovered Kimi");
    assert.equal(discovered?.contextWindow, 999999);
  });
});
