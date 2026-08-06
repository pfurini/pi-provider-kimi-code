/**
 * R2 reasoning-key dialect (plan PR 5, §4.4 "observe reasoning_content vs
 * reasoning inbound, echo same key outbound"). This is the response-derived half
 * the overlay owns: the streaming overlay learns which wire key the peer speaks
 * from Pi's parsed thinking blocks (Pi records the winning inbound field name in
 * each block's `thinkingSignature`, openai-completions.ts:499-506) and persists
 * it on factory state, so the NEXT turn's preserved-thinking back-fill echoes the
 * same key. Both halves run through the real `createKimiStreamSimple` path — no
 * hand-built event or helper stands in for the pipeline.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

import type { Api, Context, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { buildOverrideModels } from "../src/models.ts";
import { createKimiStreamSimple } from "../src/stream.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import { DEFAULT_REASONING_KEY, type KimiRuntimeState } from "../src/runtime-state.ts";

function makeState(): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-reasoning",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
    reasoningKey: DEFAULT_REASONING_KEY,
  };
}

// A complete openai-completions SSE whose assistant turn streams reasoning under
// `field` (e.g. "reasoning" or "reasoning_text"), then a token of text and a
// stop. Pi's parser records `field` as the thinking block's thinkingSignature.
function sseWithReasoning(field: string): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 1,
      model: "kimi",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const body =
    chunk({ role: "assistant", [field]: "pondering the request" }, null) +
    chunk({ content: "done" }, null) +
    chunk({}, "stop") +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of iterable) void _event;
}

// The preserved-thinking history whose replayed assistant turn gets the empty
// reasoning back-fill; identical in shape to the oracle "thinking-reasoning-echo"
// conversation. Driven with reasoning "high" so `thinking.keep === "all"`.
const REPLAY_CONTEXT: Context = {
  systemPrompt: "You are a coding agent.",
  messages: [
    { role: "user", content: "Show me package.json.", timestamp: 0 },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_read_1", name: "read_file", arguments: {} }],
      api: "openai-completions",
      provider: "kimi-coding",
      model: "kimi-for-coding",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 0,
    },
    {
      role: "toolResult",
      toolCallId: "call_read_1",
      toolName: "read_file",
      content: [{ type: "text", text: "{}" }],
      isError: false,
      timestamp: 0,
    },
    { role: "user", content: "Thanks.", timestamp: 0 },
  ],
  tools: [
    {
      name: "read_file",
      description: "Read a file from disk.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    } as unknown as Context["tools"] extends (infer T)[] ? T : never,
  ],
};

// Capture the wire payload the overlay would POST for `context`, without a
// network call: onPayload throws after the overlay's first (back-filling) pass.
async function captureReplayBody(
  state: KimiRuntimeState,
  model: Model<Api>,
  reasoning: ThinkingLevel,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const stream = createKimiStreamSimple(state)(model, REPLAY_CONTEXT, {
    apiKey: "test-key",
    reasoning,
    onPayload: (payload) => {
      captured = payload as Record<string, unknown>;
      throw new Error("payload captured");
    },
  });
  try {
    await drain(stream);
  } catch {
    // The onPayload throw short-circuits before the POST; the body is captured.
  }
  assert.ok(captured, "overlay never produced a wire payload");
  return JSON.parse(JSON.stringify(captured)) as Record<string, unknown>;
}

function replayedAssistant(body: Record<string, unknown>): Record<string, unknown> {
  const messages = body.messages as Array<Record<string, unknown>>;
  const assistant = messages.find((m) => m.role === "assistant");
  assert.ok(assistant, "expected a replayed assistant message");
  return assistant;
}

describe("R2 reasoning-key dialect: observe inbound, echo outbound", () => {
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

  it("observes the inbound wire key from the streamed response and writes it to factory state", async () => {
    const state = makeState();
    assert.equal(state.reasoningKey, "reasoning_content", "seeded to the default");

    const fetchReasoning: typeof fetch = async () => sseWithReasoning("reasoning");
    await drain(
      createKimiStreamSimple(state)(
        overrideModel,
        { messages: [] },
        {
          apiKey: "test-key",
          fetch: fetchReasoning,
        },
      ),
    );

    assert.equal(
      state.reasoningKey,
      "reasoning",
      "the overlay flips the dialect to the key the peer actually spoke",
    );
  });

  it("echoes the observed key across turns: the next request's back-fill uses it", async () => {
    const state = makeState();

    // Turn 1: the server speaks `reasoning`.
    const fetchReasoning: typeof fetch = async () => sseWithReasoning("reasoning");
    await drain(
      createKimiStreamSimple(state)(
        overrideModel,
        { messages: [] },
        {
          apiKey: "test-key",
          fetch: fetchReasoning,
        },
      ),
    );
    assert.equal(state.reasoningKey, "reasoning");

    // Turn 2: the preserved-thinking back-fill on the SAME factory state now
    // writes `reasoning`, never the default `reasoning_content`.
    const body = await captureReplayBody(state, overrideModel, "high");
    const assistant = replayedAssistant(body);
    assert.equal(assistant.reasoning, "", "back-fill echoes the observed key");
    assert.equal(
      assistant.reasoning_content,
      undefined,
      "the default key is not written once another dialect is observed",
    );
  });

  it("defaults to reasoning_content when the peer speaks it (and with no observation)", async () => {
    // No observation yet: the back-fill uses the seeded default.
    const fresh = makeState();
    const defaultBody = await captureReplayBody(fresh, overrideModel, "high");
    const defaultAssistant = replayedAssistant(defaultBody);
    assert.equal(defaultAssistant.reasoning_content, "");
    assert.equal(defaultAssistant.reasoning, undefined);

    // Observing `reasoning_content` keeps the default.
    const observed = makeState();
    const fetchContent: typeof fetch = async () => sseWithReasoning("reasoning_content");
    await drain(
      createKimiStreamSimple(observed)(
        overrideModel,
        { messages: [] },
        {
          apiKey: "test-key",
          fetch: fetchContent,
        },
      ),
    );
    assert.equal(observed.reasoningKey, "reasoning_content");
  });

  it("does not flip the dialect for a wire key outside the vendored known set", async () => {
    // Pi can surface reasoning under `reasoning_text`; it is not a Kimi dialect
    // key (not in KNOWN_REASONING_KEYS), so the fail-closed default holds — the
    // same validation that keeps an anthropic encrypted thinkingSignature (never
    // one of the three literals) from cross-contaminating the openai dialect (I6).
    const state = makeState();
    const fetchOther: typeof fetch = async () => sseWithReasoning("reasoning_text");
    await drain(
      createKimiStreamSimple(state)(
        overrideModel,
        { messages: [] },
        {
          apiKey: "test-key",
          fetch: fetchOther,
        },
      ),
    );
    assert.equal(state.reasoningKey, "reasoning_content", "unknown key never flips the dialect");
  });
});
