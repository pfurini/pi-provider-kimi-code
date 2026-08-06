/**
 * WS-Q capability-probe activation gate (D1 fork-only) and the four plan
 * §10 assertions for tests/agent-fallback.test.ts: canonical APIs
 * everywhere; bare Agent without streamFn (against the WS-P fork) gets
 * composed behavior; no global registry mutation; session-resume model
 * reuse.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  piForkCapabilities,
} from "@earendil-works/pi-coding-agent";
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
    unregisterProvider(name: string) {
      providerConfigs.delete(name);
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

interface BareAgentStream {
  result(): Promise<{ stopReason?: string }>;
}

interface BareAgentStreamFn {
  (
    model: Model<Api>,
    context: { messages: unknown[] },
    options?: Record<string, unknown>,
  ): BareAgentStream | Promise<BareAgentStream>;
  readonly name: string;
}

interface BareAgent {
  streamFunction: BareAgentStreamFn;
}

// pi-agent-core (the package that owns `Agent`) is not a project dependency —
// it only exists here to exercise the WS-P composed-default-stream-fn
// contract (plan §10), and adding it as a devDependency would require it to
// resolve from npm on its own, which scripts/setup-pi-fork.mjs's header
// already flags as a hazard for the fork's other transitive packages (they
// are not published; the fork build supplies the whole closure). Reached
// instead by following the realpath of the node_modules/@earendil-works/
// pi-coding-agent symlink (pi-fork.json) out to its sibling package in the
// fork checkout, then a dynamic import with a computed specifier — the same
// invisible-to-tsc technique src/stream.ts uses for pi-ai's versioned
// subpath exports.
async function loadBareAgentConstructor(): Promise<
  new (options: Record<string, unknown>) => BareAgent
> {
  const codingAgentEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const codingAgentRealPath = realpathSync(fileURLToPath(codingAgentEntry));
  // .../packages/coding-agent/dist/index.js -> .../packages/agent/dist/index.js
  const packagesDir = dirname(dirname(dirname(codingAgentRealPath)));
  const agentEntry = join(packagesDir, "agent", "dist", "index.js");
  const agentModule = (await import(pathToFileURL(agentEntry).href)) as {
    Agent: new (options: Record<string, unknown>) => BareAgent;
  };
  return agentModule.Agent;
}

function kimiOverlayModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "k3",
    name: "Kimi K3",
    api: "anthropic-messages",
    provider: "kimi-coding",
    baseUrl: "https://example.invalid/wire",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 131072,
    ...overrides,
  } as Model<Api>;
}

// The gate must cover every marker package code depends on, not just one taken
// as a proxy for the others: a build carrying a subset degrades silently
// (ignored refresh options, mis-scoped hooks, unhardened OAuth errors).
const REQUIRED_MARKERS = [
  "composed-default-stream-fn",
  "provider-event-model",
  "force-oauth-refresh",
  "kimi-oauth-error-hardening",
  "unscoped-bare-agent-ambiguity",
];

describe("assertKimiForkCapabilities", () => {
  it("throws an actionable error naming the fork requirement when caps is undefined", () => {
    assert.throws(
      () => assertKimiForkCapabilities(undefined),
      (error: unknown) =>
        error instanceof Error &&
        REQUIRED_MARKERS.every((marker) => error.message.includes(marker)) &&
        /fork/i.test(error.message),
    );
  });

  it("throws when caps carries an unrelated marker only", () => {
    assert.throws(
      () => assertKimiForkCapabilities(new Set(["some-other-capability"])),
      (error: unknown) =>
        error instanceof Error && error.message.includes("composed-default-stream-fn"),
    );
  });

  for (const missing of REQUIRED_MARKERS) {
    it(`throws naming only the missing marker when caps lacks ${missing}`, () => {
      const partial = new Set(REQUIRED_MARKERS.filter((marker) => marker !== missing));
      assert.throws(
        () => assertKimiForkCapabilities(partial),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(missing), `expected ${missing} to be named`);
          for (const present of partial) {
            assert.ok(!error.message.includes(present), `${present} is present, must not be named`);
          }
          return true;
        },
      );
    });
  }

  it("resolves cleanly when caps has every required marker", () => {
    assert.doesNotThrow(() => assertKimiForkCapabilities(new Set(REQUIRED_MARKERS)));
  });
});

describe("installed Pi build (guards dev/CI runs against the fork)", () => {
  it("exposes piForkCapabilities containing every marker the gate requires", () => {
    assert.ok(piForkCapabilities, "expected piForkCapabilities to be exported by the fork build");
    for (const marker of REQUIRED_MARKERS) {
      assert.ok(piForkCapabilities.has(marker), `pinned fork must expose ${marker}`);
    }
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

describe("bare Agent without streamFn gets composed behavior (WS-P fork, plan §10)", () => {
  it("routes through the session-installed overlay's streamSimple and applies package middleware", async () => {
    const cwd = tempDir("kimi-bare-agent-cwd");
    const agentDir = tempDir("kimi-bare-agent-agentdir");

    await withCwd(cwd, async () => {
      const Agent = await loadBareAgentConstructor();
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
      });
      modelRuntime.registerProvider("kimi-coding", {
        api: "anthropic-messages",
        streamSimple: streamSimpleKimi,
      });
      const model = kimiOverlayModel();

      const { session } = await createAgentSession({
        cwd,
        agentDir,
        model,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({}),
        sessionManager: SessionManager.inMemory(cwd),
      });
      cleanups.push(async () => session.dispose());

      let captured: { headers?: Headers; body?: Record<string, unknown> } | undefined;
      const fakeFetch: typeof fetch = async (_url, init) => {
        captured = {
          headers: init?.headers as Headers | undefined,
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
        };
        throw new Error("intercepted before the network boundary");
      };

      // Constructed independently of the session, with no explicit streamFn —
      // mirrors the fork's own bareAgent() helper in
      // packages/coding-agent/test/default-stream-fn.test.ts.
      const agent = new Agent({});
      assert.equal(
        agent.streamFunction.name,
        "composedDefaultStreamFn",
        "expected the bare Agent to fall back to the fork's process-default stream function",
      );

      const stream = await agent.streamFunction(
        model,
        { messages: [] },
        {
          apiKey: "test-key",
          fetch: fakeFetch,
          sessionId: "kimi-bare-agent-probe",
        },
      );
      const message = await stream.result();

      assert.ok(
        captured,
        "expected the bare agent's request to reach the wire boundary through the overlay's streamSimple",
      );
      assert.equal(
        message.stopReason,
        "error",
        "fakeFetch aborts before a response; streamSimpleKimi surfaces that as an error event, not a rejection",
      );

      // The `thinking` field (normalizeKimiPayload's reasoning mapping) proves the
      // request went through the package's own streamSimple middleware: pi-ai's
      // raw anthropic serializer emits only {model, messages, max_tokens, stream}
      // and never adds `thinking`. (prompt_cache_key is no longer auto-injected
      // from sessionId — C3.2 — so it cannot be the witness; identity headers are
      // not a proof either since the ephemeral default state resolves to the
      // native identity mode, D5 — see headers.test.ts.)
      assert.ok(
        (captured?.body as Record<string, unknown> | undefined)?.thinking !== undefined,
        "the overlay must add a thinking object the raw compat serializer never emits",
      );
    });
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
