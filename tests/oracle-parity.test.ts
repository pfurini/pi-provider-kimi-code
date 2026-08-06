/**
 * Hermetic wire-faithfulness oracle — override-mode parity (plan PR 5, WS-E I8).
 *
 * The fixtures under tests/fixtures/oracle/ are the EXACT chat-completions
 * request bodies the REAL pinned kimi-code v2 provider (kimi transport) would
 * POST for each scripted conversation, captured hermetically (no network) and
 * canonicalized by scripts/oracle/generate.mjs. This suite drives our override
 * pipeline (pi-ai's openai-completions serializer + normalizeKimiPayload) over
 * the semantically-identical Pi `Context` and asserts our wire matches the
 * fixture, modulo the documented nonmandatory-field allowlist.
 *
 * SCOPE — override mode only. The fixtures are v2 kimi-transport captures, so
 * parity is meaningful ONLY for `openai-completions` (kimi-override). Native
 * `anthropic-messages` is out of scope BY DESIGN: a diff there is a protocol
 * difference, not a faithfulness bug.
 *
 * ALLOWLIST — nonmandatory fields only (review I13). A §4.4 No/Verify
 * normalization can NEVER be allowlisted. The only entries are OpenAI-serializer
 * defaults pi-ai emits that the official kimi client omits and the Kimi server
 * ignores:
 *   - top-level `store` (pi-ai sends `store:false`; upstream sends nothing)
 *   - per-tool `function.strict` (pi-ai sends `strict:false`; upstream omits)
 * Both are stripped from BOTH sides before comparison. Schema `parameters` is
 * mandatory and is reconciled by canonicalization (deref), never allowlisting.
 *
 * The Pi `Context` for each conversation is authored here by hand to correspond
 * to the kosong conversation of the same name in scripts/oracle/conversations.mjs
 * (see scripts/oracle/README.md). The two independent authorings are what let
 * the oracle catch assembly drift, not just leaf-conversion drift.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Api, Context, Model, Usage } from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { buildOverrideModels } from "../src/models.ts";
import { createKimiStreamSimple } from "../src/stream.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";
import { canonicalizeBody } from "../scripts/oracle/canonicalize.mjs";

const READ_FILE_TOOL = {
  name: "read_file",
  description: "Read a file from disk.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Path to read" } },
    required: ["path"],
    additionalProperties: false,
  },
} as unknown as Context["tools"] extends (infer T)[] ? T : never;

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// Pi Context authored to mirror scripts/oracle/conversations.mjs by name.
const PI_CONTEXTS: Record<string, Context> = {
  "system-tools-user-text": {
    systemPrompt: "You are a coding agent.",
    messages: [{ role: "user", content: "Read package.json.", timestamp: 0 }],
    tools: [READ_FILE_TOOL],
  },
  "multi-turn-tool-result": {
    systemPrompt: "You are a coding agent.",
    messages: [
      { role: "user", content: "Show me package.json.", timestamp: 0 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_read_1",
            name: "read_file",
            arguments: { path: "package.json" },
          },
        ],
        api: "openai-completions",
        provider: "kimi-coding",
        model: "kimi-for-coding",
        usage: ZERO_USAGE,
        stopReason: "toolUse",
        timestamp: 0,
      },
      {
        role: "toolResult",
        toolCallId: "call_read_1",
        toolName: "read_file",
        content: [{ type: "text", text: '{"name":"demo","version":"1.0.0"}' }],
        isError: false,
        timestamp: 0,
      },
      { role: "user", content: "Thanks.", timestamp: 0 },
    ],
    tools: [READ_FILE_TOOL],
  },
};

// Nonmandatory-field allowlist (see the file header + I13). Stripped from both
// sides symmetrically. NEVER add a §4.4 mandatory field here.
const ALLOWLISTED_TOP_LEVEL = ["store"] as const;
const ALLOWLISTED_TOOL_FUNCTION = ["strict"] as const;

function stripAllowlisted(body: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(body);
  for (const key of ALLOWLISTED_TOP_LEVEL) delete out[key];
  const tools = out.tools;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const fn =
        tool && typeof tool === "object" ? (tool as Record<string, unknown>).function : undefined;
      if (fn && typeof fn === "object") {
        for (const key of ALLOWLISTED_TOOL_FUNCTION) delete (fn as Record<string, unknown>)[key];
      }
    }
  }
  return out;
}

function makeState(): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-oracle",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
  };
}

async function captureOurBody(
  model: Model<Api>,
  context: Context,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const stream = createKimiStreamSimple(makeState())(model, context, {
    apiKey: "test-key",
    onPayload: (payload) => {
      captured = payload as Record<string, unknown>;
      throw new Error("payload captured");
    },
  });
  try {
    for await (const _event of stream) void _event;
  } catch {
    // The onPayload throw short-circuits before the network POST; the body is
    // already captured (the overlay's second fail-closed pass is idempotent).
  }
  assert.ok(captured, "overlay never produced a wire payload");
  // Mirror the actual wire: the request body is JSON, so undefined-valued keys
  // (e.g. an unset prompt_cache_key) never reach the server. Match that here.
  return JSON.parse(JSON.stringify(captured)) as Record<string, unknown>;
}

function loadFixture(name: string): Record<string, unknown> {
  const url = new URL(`./fixtures/oracle/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
}

describe("hermetic oracle: override-mode wire parity (WS-E I8)", () => {
  let overrideModel: Model<Api>;

  before(() => {
    const models = buildOverrideModels(
      kimiCodingProvider().getModels(),
      {},
      DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
    );
    const model = models.find((m) => m.id === "kimi-for-coding") ?? models[0];
    assert.ok(model, "expected an override model");
    overrideModel = model;
  });

  for (const name of Object.keys(PI_CONTEXTS)) {
    it(`matches the v2 kimi-transport fixture for "${name}"`, async () => {
      const ours = await captureOurBody(overrideModel, PI_CONTEXTS[name]!);
      const fixture = loadFixture(name);

      const canonicalOurs = stripAllowlisted(canonicalizeBody(ours) as Record<string, unknown>);
      const canonicalFixture = stripAllowlisted(
        canonicalizeBody(fixture) as Record<string, unknown>,
      );

      assert.deepEqual(
        canonicalOurs,
        canonicalFixture,
        `override wire diverged from the v2 oracle fixture for "${name}" ` +
          `(a mandatory difference is a wire-faithfulness gap, not an allowlist candidate)`,
      );
    });
  }

  it("the corpus is override-mode only (documented scope, not native anthropic-messages)", () => {
    const metadata = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("./fixtures/oracle/metadata.json", import.meta.url)),
        "utf8",
      ),
    );
    assert.match(metadata.scope, /override-mode/);
    assert.equal(metadata.config.transport, "openai-completions");
  });
});
