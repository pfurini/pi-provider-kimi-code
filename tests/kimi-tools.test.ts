/**
 * WS-G item 5 (plan PR 4): KimiTools() installs the configured Moonshot tools
 * and the /kimi-settings command WITHOUT ever registering or unregistering a
 * provider and without running model discovery. Its settings-save path must not
 * re-register a provider it does not own (state.registersProvider === false).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  ExtensionAPI,
  ProviderConfig,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { KimiTools } from "../index.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

function freshIndexModule(tag: string): Promise<typeof import("../index.ts")> {
  return import(`../index.ts?${tag}`);
}

async function withHomeCwd<T>(dir: string, fn: () => T | Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  const originalHome = process.env.HOME;
  process.chdir(dir);
  process.env.HOME = dir;
  try {
    return await fn();
  } finally {
    process.chdir(originalCwd);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
}

interface Recorder {
  pi: ExtensionAPI;
  tools: string[];
  commands: string[];
  events: string[];
  counts: { registerProvider: number; unregisterProvider: number };
  sessionStart?: (event: unknown, ctx: unknown) => Promise<void> | void;
  activeTools: string[];
}

function foreignToolInfo(name: string): ToolInfo {
  // Distinct sourceInfo from anything this package would produce — the point
  // is that name collision detection (WS-G item 3) must not depend on this
  // shape, only on the name itself plus our own per-factory registration
  // tracking (state.registeredKimiToolNames).
  return {
    name,
    sourceInfo: {
      path: "/some/other/extension.ts",
      source: "some-other-extension",
      scope: "user",
      origin: "package",
    },
  } as unknown as ToolInfo;
}

function makeRecordingPi(options: { foreignTools?: string[] } = {}): Recorder {
  const foreignTools = options.foreignTools ?? [];
  const rec: Recorder = {
    tools: [],
    commands: [],
    events: [],
    counts: { registerProvider: 0, unregisterProvider: 0 },
    pi: undefined as unknown as ExtensionAPI,
    activeTools: [],
  };
  rec.pi = {
    registerProvider(_name: string, _config: ProviderConfig) {
      rec.counts.registerProvider++;
    },
    unregisterProvider(_name: string) {
      rec.counts.unregisterProvider++;
    },
    registerTool(tool: ToolDefinition) {
      if (!rec.tools.includes(tool.name)) rec.tools.push(tool.name);
    },
    registerCommand(name: string) {
      rec.commands.push(name);
    },
    on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
      rec.events.push(name);
      if (name === "session_start") rec.sessionStart = handler;
    },
    getActiveTools() {
      return rec.activeTools;
    },
    setActiveTools(toolNames: string[]) {
      rec.activeTools = [...toolNames];
    },
    getAllTools() {
      return [
        ...foreignTools.map((name) => foreignToolInfo(name)),
        ...rec.tools.map(
          (name) =>
            ({
              name,
              sourceInfo: {
                path: "kimi",
                source: "pi-provider-kimi-code",
                scope: "user",
                origin: "package",
              },
            }) as unknown as ToolInfo,
        ),
      ];
    },
  } as unknown as ExtensionAPI;
  return rec;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("KimiTools() (tools + settings, no provider)", () => {
  it("registers the configured Moonshot tools and /kimi-settings without touching a provider", async () => {
    const dir = tempDir("kimi-tools");
    const rec = makeRecordingPi();

    await withHomeCwd(dir, () =>
      KimiTools({ tools: { moonshot_search: { enabled: true } } })(rec.pi),
    );

    assert.ok(rec.tools.includes("moonshot_search"), "expected moonshot_search to be registered");
    assert.ok(rec.commands.includes("kimi-settings"), "expected the /kimi-settings command");
    assert.equal(rec.counts.registerProvider, 0, "KimiTools must never register a provider");
    assert.equal(rec.counts.unregisterProvider, 0, "KimiTools must never unregister a provider");
    // WS-L (plan PR 6, §5): registerKimiPromptAddenda must only be wired into
    // KimiCode() — KimiTools() layers tools/settings on another provider and
    // must never inject a system prompt on top of it.
    assert.ok(
      !rec.events.includes("before_agent_start"),
      "KimiTools must never register a before_agent_start handler",
    );
  });

  it("does not register a provider even after session_start fires", async () => {
    const dir = tempDir("kimi-tools");
    const rec = makeRecordingPi();

    await withHomeCwd(dir, async () => {
      await KimiTools()(rec.pi);
      assert.ok(rec.sessionStart, "expected KimiTools to register a session_start handler");
      await rec.sessionStart?.({}, { cwd: dir, modelRegistry: {} });
    });

    assert.equal(rec.counts.registerProvider, 0);
    assert.equal(rec.counts.unregisterProvider, 0);
  });

  it("shares the duplicate-install guard: a second install on the same handle throws", async () => {
    const dir = tempDir("kimi-tools");
    const rec = makeRecordingPi();

    await withHomeCwd(dir, async () => {
      await KimiTools()(rec.pi);
      await assert.rejects(
        async () => {
          await KimiTools()(rec.pi);
        },
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes("already installed") &&
          error.message.includes("ExtensionAPI"),
      );
    });
  });
});

describe("duplicate tool-name detection (WS-G item 3, plan PR 7)", () => {
  it("a foreign tool with the same name is not overridden: warns once, skips registration and activation", async () => {
    const dir = tempDir("kimi-tools");
    const rec = makeRecordingPi({ foreignTools: ["moonshot_search"] });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));

    try {
      await withHomeCwd(dir, async () => {
        await KimiTools({ tools: { moonshot_search: { enabled: true } } })(rec.pi);
        await rec.sessionStart?.({}, { cwd: dir, modelRegistry: {} });
      });
    } finally {
      console.warn = originalWarn;
    }

    assert.ok(!rec.tools.includes("moonshot_search"), "must not register over a foreign tool");
    assert.ok(!rec.activeTools.includes("moonshot_search"), "must not claim activation");
    assert.equal(warnings.length, 1, "the collision notice fires once (per-factory dedupe)");
    assert.match(warnings[0]!, /moonshot_search/);
  });

  it("no collision: registers and activates as today", async () => {
    const dir = tempDir("kimi-tools");
    const rec = makeRecordingPi();

    await withHomeCwd(dir, async () => {
      await KimiTools({ tools: { moonshot_search: { enabled: true } } })(rec.pi);
      await rec.sessionStart?.({}, { cwd: dir, modelRegistry: {} });
    });

    assert.ok(rec.tools.includes("moonshot_search"));
    assert.ok(rec.activeTools.includes("moonshot_search"));
  });

  it("a tool we ourselves registered earlier this session is not treated as a foreign collision on a later pass", async () => {
    const dir = tempDir("kimi-tools");
    const rec = makeRecordingPi();

    await withHomeCwd(dir, async () => {
      await KimiTools({ tools: { moonshot_search: { enabled: true } } })(rec.pi);
      // First pass: registers moonshot_search (nothing else provides that name yet).
      await rec.sessionStart?.({}, { cwd: dir, modelRegistry: {} });
      assert.ok(rec.tools.includes("moonshot_search"));

      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
      try {
        // Second pass on the SAME factory: pi.getAllTools() now reflects our
        // own earlier registration — a naive "any entry with this name is
        // foreign" check would misread that as a collision.
        await rec.sessionStart?.({}, { cwd: dir, modelRegistry: {} });
      } finally {
        console.warn = originalWarn;
      }

      assert.equal(warnings.length, 0, "our own prior registration must not warn as a collision");
      assert.ok(rec.tools.includes("moonshot_search"));
      assert.ok(rec.activeTools.includes("moonshot_search"));
    });
  });
});

// D1 fail-loudly activation policy. KimiTools' Moonshot tools use the same
// fork-only forced-refresh path as KimiCode, so on a published (non-fork) Pi
// they degrade silently: the refresh options are ignored and every stale-token
// 401 surfaces as login-required. The pinned fork always satisfies the real
// gate, so the only way to observe the failure path is to swap the gate module
// for a throwing stub.
//
// Keep this block LAST in the file: deregister() stops further interception but
// does not evict the tagged index.ts instance already built against the stub, so
// anything importing that specifier afterwards would still get the stub.
describe("KimiTools() fork-capability gate (D1)", () => {
  it("fails activation before registering anything when the gate rejects the build", async () => {
    const gateUrl = pathToFileURL(
      join(import.meta.dirname, "..", "src", "fork-capabilities.ts"),
    ).href;
    const stubUrl = pathToFileURL(
      join(import.meta.dirname, "fork-capabilities-throwing-stub.ts"),
    ).href;

    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        return resolved.url === gateUrl ? { ...resolved, url: stubUrl } : resolved;
      },
    });

    try {
      const dir = tempDir("kimi-tools-gate");
      const rec = makeRecordingPi();
      // Fresh module graph so the stub is picked up rather than the copy the
      // other cases in this file already loaded.
      const { KimiTools: GatedKimiTools } = await freshIndexModule("kimi-tools-gate");

      await withHomeCwd(dir, async () => {
        await assert.rejects(
          async () => {
            await GatedKimiTools()(rec.pi);
          },
          (error: unknown) => error instanceof Error && /piForkCapabilities/.test(error.message),
        );
      });

      assert.deepEqual(rec.tools, [], "the gate must run before any tool registration");
      assert.deepEqual(rec.commands, [], "the gate must run before the settings command");
    } finally {
      hooks.deregister();
    }
  });
});
