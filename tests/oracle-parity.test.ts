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
 *   - per-tool `function.strict` (pi-ai sends `strict:false`; upstream omits) —
 *     wherever the tool lives on the wire, top-level `tools` OR a
 *     mid-conversation `messages[].tools` deferred-tool declaration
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

import type { Api, Context, Model, ThinkingLevel, Usage } from "@earendil-works/pi-ai";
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

// The exact base64 of the 1x1 transparent PNG authored in
// scripts/oracle/conversations.mjs (IMAGE_PNG_1x1_DATA_URL) — the payload MUST
// be byte-identical on both sides or the fixture diverges on content this
// conversation does not mean to test. Keep the two literals in sync.
const PI_IMAGE_PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

// $-prefixed builtin tool (see BUILTIN_WEB_SEARCH_TOOL in
// scripts/oracle/conversations.mjs — keep the two literals in sync).
const BUILTIN_WEB_SEARCH_TOOL = {
  name: "$web_search",
  description: "Built-in web search.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "Search query" } },
    required: ["query"],
    additionalProperties: false,
  },
} as unknown as Context["tools"] extends (infer T)[] ? T : never;

// Deferred (mid-conversation) tool declaration (see WEB_SEARCH_TOOL in
// scripts/oracle/conversations.mjs — keep the two literals in sync).
const WEB_SEARCH_TOOL = {
  name: "web_search",
  description: "Search the web for information.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "Search query" } },
    required: ["query"],
    additionalProperties: false,
  },
} as unknown as Context["tools"] extends (infer T)[] ? T : never;

// Oversized tool-call id (see OVERSIZED_TOOL_CALL_ID in
// scripts/oracle/conversations.mjs — keep the two literals in sync).
const OVERSIZED_TOOL_CALL_ID = `call_read_${"a".repeat(60)}`; // 70 chars, > 64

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
  // Thinking / reasoning-echo: identical history to multi-turn-tool-result, but
  // driven with a reasoning level (see PI_REASONING). The wire delta is the
  // top-level `thinking` object plus the `reasoning_content` back-fill on the
  // replayed assistant turn — the coverage the kosong `thinking-reasoning-echo`
  // entry exists to pin.
  "thinking-reasoning-echo": {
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
  // Inline image on the override path: a small data-URL image the format gate
  // accepts and the compression ladder passes through unchanged, so our wire
  // carries the same `image_url` block the kosong side does. No tools.
  "image-inline-user": {
    systemPrompt: "You are a coding agent.",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", data: PI_IMAGE_PNG_1x1, mimeType: "image/png" },
        ],
        timestamp: 0,
      },
    ],
  },
  // $-prefixed builtin tool: mirrors the kosong "builtin-dollar-tool"
  // conversation. READ_FILE_TOOL still gets full schema normalization;
  // $web_search collapses to a bare builtin_function declaration.
  "builtin-dollar-tool": {
    systemPrompt: "You are a coding agent.",
    messages: [
      { role: "user", content: "Search for the latest Kimi release notes.", timestamp: 0 },
    ],
    tools: [READ_FILE_TOOL, BUILTIN_WEB_SEARCH_TOOL],
  },
  // Mid-conversation deferred tools: mirrors the kosong
  // "deferred-tools-message" conversation. `addedToolNames` on the toolResult
  // message is the load point our fork's deferredToolsMode:"kimi" compat uses
  // to synthesize a `{role:"system", tools:[...]}` message right after the
  // tool result — matching the kosong side's hand-authored synthetic system
  // message. `web_search` is deliberately absent from `tools` (Context.tools)
  // top-level position in the wire output — it is declared ONLY via the
  // deferred message, mirroring the kosong side.
  "deferred-tools-message": {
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
        addedToolNames: ["web_search"],
        timestamp: 0,
      },
      { role: "user", content: "Now search the web for the latest version.", timestamp: 0 },
    ],
    // web_search must still be declared in Context.tools for getToolsByName /
    // getToolsByName-equivalent lookup to find it by the deferred name — it is
    // filtered OUT of the top-level wire `tools` param because it is deferred
    // (see openai-completions.ts's activeTools filter), not because it is
    // absent from Context.tools.
    tools: [READ_FILE_TOOL, WEB_SEARCH_TOOL],
  },
  // Oversized (>64 char) tool-call id: mirrors the kosong
  // "oversized-tool-call-id" conversation. A single occurrence so neither
  // side's uniqueness-suffix collision handling is exercised — see
  // OVERSIZED_TOOL_CALL_ID's comment in scripts/oracle/conversations.mjs.
  "oversized-tool-call-id": {
    systemPrompt: "You are a coding agent.",
    messages: [
      { role: "user", content: "Show me package.json.", timestamp: 0 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: OVERSIZED_TOOL_CALL_ID,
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
        toolCallId: OVERSIZED_TOOL_CALL_ID,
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

// Per-conversation reasoning level (ThinkingLevel), threaded into the stream
// options so ctx.reasoning drives the thinking transform. Only the thinking
// conversation sets one; the rest run reasoning-less. "high" maps (via the
// default reasoningMap) to an enabled thinking with no advertised effort, so
// the oracle model emits `thinking: { type: "enabled", keep: "all" }` — matched
// upstream by `thinking: { effort: "on", keep: "all" }`.
const PI_REASONING: Record<string, ThinkingLevel> = {
  "thinking-reasoning-echo": "high",
};

// Nonmandatory-field allowlist (see the file header + I13). Stripped from both
// sides symmetrically. NEVER add a §4.4 mandatory field here.
const ALLOWLISTED_TOP_LEVEL = ["store"] as const;
const ALLOWLISTED_TOOL_FUNCTION = ["strict"] as const;

function stripToolFunctionAllowlist(tools: unknown): void {
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    const fn =
      tool && typeof tool === "object" ? (tool as Record<string, unknown>).function : undefined;
    if (fn && typeof fn === "object") {
      for (const key of ALLOWLISTED_TOOL_FUNCTION) delete (fn as Record<string, unknown>)[key];
    }
  }
}

function stripAllowlisted(body: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(body);
  for (const key of ALLOWLISTED_TOP_LEVEL) delete out[key];
  // Top-level tools AND mid-conversation messages[].tools (deferred tools,
  // §4.4 line 269): pi-ai's OpenAI-serializer `strict: false` default rides
  // on every function-tool it emits, wherever the tool lives on the wire —
  // not just the top-level `tools` array — so the allowlist must reach both.
  stripToolFunctionAllowlist(out.tools);
  if (Array.isArray(out.messages)) {
    for (const message of out.messages) {
      if (message && typeof message === "object") {
        stripToolFunctionAllowlist((message as Record<string, unknown>).tools);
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
  reasoning?: ThinkingLevel,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const stream = createKimiStreamSimple(makeState())(model, context, {
    apiKey: "test-key",
    ...(reasoning ? { reasoning } : {}),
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
      const ours = await captureOurBody(overrideModel, PI_CONTEXTS[name]!, PI_REASONING[name]);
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

  it("the two hand-authored corpora correspond (kosong fixtures ⇔ PI_CONTEXTS)", () => {
    // The captured fixtures (kosong side, listed in metadata) and the Pi Context
    // side must name the same conversations. Catches a stale bundle, a name typo
    // across the two files, a one-sided entry, or a forgotten regeneration.
    const metadata = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("./fixtures/oracle/metadata.json", import.meta.url)),
        "utf8",
      ),
    );
    assert.deepEqual(metadata.conversations, Object.keys(PI_CONTEXTS).sort());
  });
});
