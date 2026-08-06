/**
 * WS-G item 5 (plan PR 4): KimiTools() installs the configured Moonshot tools
 * and the /kimi-settings command WITHOUT ever registering or unregistering a
 * provider and without running model discovery. Its settings-save path must not
 * re-register a provider it does not own (state.registersProvider === false).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ProviderConfig, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { KimiTools } from "../index.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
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
}

function makeRecordingPi(): Recorder {
  const rec: Recorder = {
    tools: [],
    commands: [],
    events: [],
    counts: { registerProvider: 0, unregisterProvider: 0 },
    pi: undefined as unknown as ExtensionAPI,
  };
  rec.pi = {
    registerProvider(_name: string, _config: ProviderConfig) {
      rec.counts.registerProvider++;
    },
    unregisterProvider(_name: string) {
      rec.counts.unregisterProvider++;
    },
    registerTool(tool: ToolDefinition) {
      rec.tools.push(tool.name);
    },
    registerCommand(name: string) {
      rec.commands.push(name);
    },
    on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
      rec.events.push(name);
      if (name === "session_start") rec.sessionStart = handler;
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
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
