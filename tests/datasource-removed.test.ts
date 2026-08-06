/**
 * D10 (plan PR 5): the built-in kimi_datasource tool is gone. It is not a known
 * tool, a config still carrying `tools.kimi_datasource` loads (warn once, ignore
 * the key, continue), and users are pointed at the official Kimi datasource MCP
 * plugin. Per-tool settings/registration behavior for the surviving 2-tool set
 * is covered in tests/kimi-tools.test.ts and tests/settings-ui.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KIMI_TOOL_NAMES, getGlobalKimiCodeConfigPath, loadKimiCodeConfig } from "../src/config.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

describe("kimi_datasource removal (D10)", () => {
  it("is not a known tool name", () => {
    assert.deepEqual([...KIMI_TOOL_NAMES].sort(), ["moonshot_fetch", "moonshot_search"]);
    assert.ok(!(KIMI_TOOL_NAMES as readonly string[]).includes("kimi_datasource"));
  });

  it("loads a config still carrying tools.kimi_datasource, ignoring the key with a one-time MCP-pointer notice", () => {
    const cwd = tempDir("kimi-ds-cwd");
    const home = tempDir("kimi-ds-home");
    writeJson(getGlobalKimiCodeConfigPath(home), {
      tools: {
        moonshot_search: { enabled: true },
        kimi_datasource: { enabled: true, default_collapsed: false },
      },
    });

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let loaded;
    try {
      // First load emits the migration notice; a second load with the key still
      // present must stay silent (one-time — the notice must not spam per reload).
      loaded = loadKimiCodeConfig({ cwd, home, env: {} });
      loadKimiCodeConfig({ cwd, home, env: {} });
    } finally {
      console.warn = originalWarn;
    }

    // The key is ignored: the validated config carries only the surviving tools.
    assert.deepEqual(Object.keys(loaded.tools).sort(), ["moonshot_fetch", "moonshot_search"]);
    // The rest of the config still loads (continue, not throw).
    assert.equal(loaded.tools.moonshot_search.enabled, true);

    assert.equal(warnings.length, 1, "the notice fires exactly once across two loads");
    assert.match(warnings[0]!, /kimi_datasource/);
    assert.match(warnings[0]!, /MCP/i);
  });
});
