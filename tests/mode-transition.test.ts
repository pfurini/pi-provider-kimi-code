/**
 * WS-F / review I3 (plan PR 4): re-register the provider from scratch on every
 * mode transition. Pi's registerProvider merges defined fields over the previous
 * registration and preserves omitted ones, so a bare native overlay registered
 * after an override would keep stale models/baseUrl/refreshModels. Every
 * registration path must therefore unregisterProvider(PROVIDER_ID) immediately
 * before registerProvider — on the initial load and on every transition
 * (override↔native, project-trust flip, cwd/session change all route through
 * registerKimiProvider after the reload refreshes state.config.provider.mode).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";

import { DEFAULT_KIMI_CODE_CONFIG, type KimiCodeProviderMode } from "../src/config.ts";
import { createToolSchemaCache } from "../src/schema-dedup.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";
import { registerKimiProvider } from "../index.ts";

const PROVIDER_ID = "kimi-coding";

interface LogEntry {
  op: "register" | "unregister";
  name: string;
  config?: ProviderConfig;
}

function makeRecordingPi(): { pi: ExtensionAPI; log: LogEntry[] } {
  const log: LogEntry[] = [];
  const pi = {
    registerProvider(name: string, config: ProviderConfig) {
      log.push({ op: "register", name, config });
    },
    unregisterProvider(name: string) {
      log.push({ op: "unregister", name });
    },
  } as unknown as ExtensionAPI;
  return { pi, log };
}

const nativeSnapshot: readonly Model<Api>[] = [
  {
    id: "kimi-for-coding",
    name: "Kimi for Coding",
    api: "anthropic-messages",
    provider: "kimi-coding",
    baseUrl: "https://api.kimi.com/coding",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 262144,
  } as Model<Api>,
];

function makeState(mode: KimiCodeProviderMode): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-transition",
    config: {
      ...DEFAULT_KIMI_CODE_CONFIG,
      provider: { mode, identityHeaders: "native" },
    },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    nativeSnapshot,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: true,
  };
}

function lastRegister(log: LogEntry[]): ProviderConfig {
  const entry = [...log].reverse().find((e) => e.op === "register");
  assert.ok(entry?.config, "expected a register call");
  return entry.config;
}

describe("mode transition re-registration (WS-F / I3)", () => {
  it("unregisters immediately before every registerProvider", async () => {
    const { pi, log } = makeRecordingPi();
    await registerKimiProvider(pi, makeState("native"));

    const registerIndex = log.findIndex((e) => e.op === "register");
    assert.ok(registerIndex > 0, "expected an unregister before the register");
    assert.equal(log[registerIndex - 1].op, "unregister");
    assert.equal(log[registerIndex - 1].name, PROVIDER_ID);
    assert.equal(log[registerIndex].name, PROVIDER_ID);
  });

  it("override → native drops all override fields (no models, baseUrl, refreshModels)", async () => {
    const { pi, log } = makeRecordingPi();
    const state = makeState("kimi-override");
    await registerKimiProvider(pi, state);

    // Transition: a reload flips the mode on the same state object.
    state.config = { ...state.config, provider: { mode: "native", identityHeaders: "native" } };
    await registerKimiProvider(pi, state);

    const config = lastRegister(log) as ProviderConfig & { refreshModels?: unknown };
    assert.equal(config.models, undefined, "native registration must carry no models");
    assert.equal(config.baseUrl, undefined, "native registration must carry no baseUrl");
    assert.equal(
      config.refreshModels,
      undefined,
      "native registration must carry no refreshModels",
    );
    assert.equal(config.api, "anthropic-messages");
    // Ordering: the final register was preceded by an unregister.
    const lastRegisterIndex = log.map((e) => e.op).lastIndexOf("register");
    assert.equal(log[lastRegisterIndex - 1].op, "unregister");
  });

  it("native → override registers override models and baseUrl", async () => {
    const { pi, log } = makeRecordingPi();
    const state = makeState("native");
    await registerKimiProvider(pi, state);

    state.config = {
      ...state.config,
      provider: { mode: "kimi-override", identityHeaders: "native" },
    };
    await registerKimiProvider(pi, state);

    const config = lastRegister(log);
    assert.equal(config.api, "openai-completions");
    assert.ok(config.baseUrl, "override registration must carry a baseUrl");
    assert.ok(
      Array.isArray(config.models) && config.models.length > 0,
      "override registers models",
    );
  });

  it("a project-trust flip (untrusted→trusted changing mode) re-registers cleanly", async () => {
    const { pi, log } = makeRecordingPi();
    // Untrusted: home config native. Trust is granted and the project config
    // sets kimi-override; the reload updates state.config.provider.mode.
    const state = makeState("native");
    await registerKimiProvider(pi, state);
    state.projectTrusted = true;
    state.config = {
      ...state.config,
      provider: { mode: "kimi-override", identityHeaders: "native" },
    };
    await registerKimiProvider(pi, state);

    const lastRegisterIndex = log.map((e) => e.op).lastIndexOf("register");
    assert.equal(log[lastRegisterIndex - 1].op, "unregister");
    assert.equal(lastRegister(log).api, "openai-completions");
  });

  it("a cwd/session change to a different mode re-registers with no stale fields", async () => {
    const { pi, log } = makeRecordingPi();
    const state = makeState("kimi-override");
    await registerKimiProvider(pi, state);
    // New session in a different cwd whose project config sets native.
    state.cwd = "/tmp/other-project";
    state.config = { ...state.config, provider: { mode: "native", identityHeaders: "native" } };
    await registerKimiProvider(pi, state);

    const config = lastRegister(log) as ProviderConfig & { refreshModels?: unknown };
    assert.equal(config.models, undefined);
    assert.equal(config.baseUrl, undefined);
    assert.equal(config.refreshModels, undefined);
  });

  it("override with no cached snapshot keeps the current registration (no teardown into a void)", async () => {
    const { pi, log } = makeRecordingPi();
    const state = makeState("kimi-override");
    state.nativeSnapshot = undefined;
    await registerKimiProvider(pi, state);

    assert.equal(log.length, 0, "must not unregister when it would register nothing");
  });
});
