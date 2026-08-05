/**
 * WS-Q capability-probe activation gate (D1 fork-only) and, as the sub-plan's
 * slices land, the canonical-API / no-global-mutation / session-resume
 * assertions from plan §10's tests/agent-fallback.test.ts.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { ModelRuntime, piForkCapabilities } from "@earendil-works/pi-coding-agent";
import { assertKimiForkCapabilities } from "../src/fork-capabilities.ts";
import { streamSimpleKimi } from "../src/stream.ts";
import registerKimiCodeExtension, { KimiCode, kimiModelDiscoverySettled } from "../index.ts";

function tempDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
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
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  const pending = cleanups.splice(0).reverse();
  for (const cleanup of pending) await cleanup();
});

function makeMinimalPi() {
  const providerConfigs = new Map<string, ProviderConfig>();
  const eventHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    registerProvider(name: string, config: ProviderConfig) {
      providerConfigs.set(name, config);
    },
    registerTool() {},
    registerCommand() {},
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const handlers = eventHandlers.get(eventName) ?? [];
      handlers.push(handler);
      eventHandlers.set(eventName, handlers);
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;
  cleanups.push(async () => {
    for (const handler of eventHandlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "exit" }, {});
    }
  });
  return { pi, providerConfigs };
}

async function loadPiAiCompat(): Promise<{
  getApiProvider: (api: string) => unknown;
} | null> {
  try {
    return (await import("@earendil-works/pi-ai/compat")) as {
      getApiProvider: (api: string) => unknown;
    };
  } catch {
    return null;
  }
}

describe("assertKimiForkCapabilities", () => {
  it("throws an actionable error naming the fork requirement when caps is undefined", () => {
    assert.throws(
      () => assertKimiForkCapabilities(undefined),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("composed-default-stream-fn") &&
        /fork/i.test(error.message),
    );
  });

  it("throws when caps is present but lacks the marker", () => {
    assert.throws(
      () => assertKimiForkCapabilities(new Set(["some-other-capability"])),
      (error: unknown) =>
        error instanceof Error && error.message.includes("composed-default-stream-fn"),
    );
  });

  it("resolves cleanly when caps has the marker", () => {
    assert.doesNotThrow(() => assertKimiForkCapabilities(new Set(["composed-default-stream-fn"])));
  });
});

describe("installed Pi build (guards dev/CI runs against the fork)", () => {
  it("exposes piForkCapabilities containing composed-default-stream-fn", () => {
    assert.ok(piForkCapabilities, "expected piForkCapabilities to be exported by the fork build");
    assert.ok(piForkCapabilities.has("composed-default-stream-fn"));
  });
});

describe("no global api-provider mutation (WS-A item 2)", () => {
  it("leaves pi-ai's global compat registry untouched after loading the extension", async (t) => {
    const compat = await loadPiAiCompat();
    if (!compat) {
      t.skip("pi-ai has no ./compat export in this build");
      return;
    }

    const beforeAnthropic = compat.getApiProvider("anthropic-messages");
    const beforeOpenAI = compat.getApiProvider("openai-completions");

    const cwd = tempDir("kimi-agent-fallback-cwd");
    const { pi } = makeMinimalPi();
    await withCwd(cwd, () => registerKimiCodeExtension(pi));
    await kimiModelDiscoverySettled();

    assert.equal(compat.getApiProvider("anthropic-messages"), beforeAnthropic);
    assert.equal(compat.getApiProvider("openai-completions"), beforeOpenAI);
  });
});

describe("overlay registration (native default, WS-A acceptance)", () => {
  it("registers the overlay on kimi-coding with the canonical anthropic-messages api, nothing kimi-*", async () => {
    const cwd = tempDir("kimi-agent-fallback-cwd");
    const { pi, providerConfigs } = makeMinimalPi();

    await withCwd(cwd, () => registerKimiCodeExtension(pi));
    await kimiModelDiscoverySettled();

    const provider = providerConfigs.get("kimi-coding");
    assert.ok(provider, "expected an overlay registered on kimi-coding");
    assert.equal(provider.api, "anthropic-messages");
    assert.ok(
      !String(provider.api).startsWith("kimi-"),
      `unexpected custom api id: ${provider.api}`,
    );
    assert.equal(provider.models, undefined, "native mode registers no models (WS-B item 1)");
    assert.equal(provider.oauth, undefined, "native mode registers no oauth (E1)");
    assert.equal(provider.apiKey, undefined, "native mode registers no apiKey (E1)");
  });
});

describe("duplicate factory installation guard (WS-A item 4, E7)", () => {
  it("throws one actionable error on a second KimiCode() install against the same ExtensionAPI handle", async () => {
    const cwd = tempDir("kimi-duplicate-install-cwd");
    const { pi } = makeMinimalPi();

    await withCwd(cwd, () => registerKimiCodeExtension(pi));
    await kimiModelDiscoverySettled();

    await assert.rejects(
      withCwd(cwd, () => KimiCode()(pi)),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("already installed") &&
        error.message.includes("ExtensionAPI"),
    );
  });

  it("keeps separate ExtensionAPI handles isolated: a duplicate on a different pi never throws", async () => {
    const cwd = tempDir("kimi-duplicate-install-cwd");
    const first = makeMinimalPi();
    const second = makeMinimalPi();

    await withCwd(cwd, () => KimiCode()(first.pi));
    await assert.doesNotReject(withCwd(cwd, () => KimiCode()(second.pi)));
  });
});

describe("session-resume model reuse (plan §10)", () => {
  it("a persisted {provider:kimi-coding, id:k3, api:anthropic-messages} session record resolves after reload", async () => {
    const authDir = tempDir("kimi-session-resume-auth");
    const rt = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(authDir, "auth.json"),
    });
    const registerOverlay = () =>
      rt.registerProvider("kimi-coding", {
        api: "anthropic-messages",
        streamSimple: streamSimpleKimi,
      });

    registerOverlay();
    const persistedSessionModel = { provider: "kimi-coding", id: "k3", api: "anthropic-messages" };
    const before = rt.getModel(persistedSessionModel.provider, persistedSessionModel.id);
    assert.ok(before, "expected the persisted session model to resolve before reload");
    assert.equal(before.api, persistedSessionModel.api);

    // A /reload retires and re-runs the extension factory, which unregisters
    // then re-registers the overlay (existing reload discipline, unaffected
    // by this PR — WS-F/PR4 owns the transition mechanics).
    rt.unregisterProvider("kimi-coding");
    registerOverlay();

    const after = rt.getModel(persistedSessionModel.provider, persistedSessionModel.id);
    assert.ok(after, "expected the persisted session model to resolve after reload");
    assert.equal(after.api, persistedSessionModel.api);
    assert.deepEqual(after, before);
  });
});
