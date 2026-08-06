/**
 * B4 (plan PR 5, §10) — fail-closed overlay ownership over compaction shapes.
 *
 * Scope boundary (important): pi-ai owns context→wire serialization. A hook or a
 * compaction/branch-summary pass hands the overlay a wire payload; it cannot make
 * pi-ai emit raw developer roles, oversized tool-call ids, or `$`-prefixed tool
 * names, because pi-ai rejects those before onPayload fires. So this suite pins
 * the OTHER half of B4: `normalizeKimiPayload` is TOTAL over the edge-case wire
 * shapes a compaction/summary turn can carry — every mandatory §4.4 No/Verify
 * normalization fires, and re-applying is a no-op (the overlay double-applies,
 * fail-closed). The ownership half — a throwing Kimi-scoped
 * before_provider_request hook still yields a normalized wire — is pinned in
 * tests/provider-hooks.test.ts (B4). Per-transform coverage lives in
 * tests/payload.test.ts; this suite proves they all survive together on one
 * compaction-shaped payload with no hooks in play.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import {
  applyKimiPayloadMutations,
  normalizeKimiPayload,
  type JsonRecord,
  type KimiPayloadContext,
  type NormalizeKimiPayloadContext,
} from "../src/payload.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";

const ctx = (): NormalizeKimiPayloadContext => ({
  api: "openai-completions",
  cacheRetention: "short",
  modelConfig: { ...DEFAULT_KIMI_CODE_CONFIG.model },
  schemaCache: createToolSchemaCache(),
});

// A compaction + branch-summary turn as it reaches the wire: a system prompt, a
// summary carried as a "developer" role (Kimi rejects developer), a replayed
// assistant tool call whose id exceeds the 64-char cap, the matching tool
// result, a `$`-builtin declared both top-level and mid-conversation, plus the
// deprecated max_tokens and stream:true the OpenAI serializer emits.
const OVERSIZED_ID = "call_" + "a".repeat(70); // 75 chars, all id-safe
const CAPPED_ID = OVERSIZED_ID.slice(0, 64);

function compactionPayload(): JsonRecord {
  return {
    model: "kimi-for-coding",
    stream: true,
    max_tokens: 4096,
    tools: [
      { type: "function", function: { name: "$web_search" } },
      {
        type: "function",
        function: { name: "read_file", parameters: { type: "object", properties: {} } },
      },
    ],
    messages: [
      { role: "system", content: "You are a coding agent." },
      { role: "developer", content: "Conversation summary: the user asked to refactor X." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: OVERSIZED_ID,
            type: "function",
            function: { name: "read_file", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: OVERSIZED_ID, content: "file contents" },
      {
        role: "user",
        content: "continue",
        tools: [{ type: "function", function: { name: "$rag" } }],
      },
    ],
  };
}

describe("compaction/branch-summary wire is fully normalized (B4)", () => {
  it("applies every mandatory §4.4 normalization on one compaction-shaped payload", () => {
    const payload = compactionPayload();
    normalizeKimiPayload(payload, ctx());

    const messages = payload.messages as JsonRecord[];

    // developer -> system (Kimi has no developer role)
    assert.equal(messages[1]?.role, "system");
    assert.ok(!messages.some((m) => m.role === "developer"), "no developer role survives");

    // 64-char tool-call-id cap, consistent across assistant id and tool result
    const assistantMsg = messages[2] as JsonRecord;
    const capped = (assistantMsg.tool_calls as JsonRecord[])[0]?.id;
    assert.equal(capped, CAPPED_ID);
    assert.equal((capped as string).length, 64);
    assert.equal(messages[3]?.tool_call_id, CAPPED_ID, "tool result id stays consistent");

    // $-builtins -> builtin_function (no params), top-level and mid-conversation
    const tools = payload.tools as JsonRecord[];
    assert.deepEqual(tools[0], { type: "builtin_function", function: { name: "$web_search" } });
    const msgTools = messages[4]?.tools as JsonRecord[];
    assert.deepEqual(msgTools[0], { type: "builtin_function", function: { name: "$rag" } });

    // max_tokens -> max_completion_tokens (openai path)
    assert.equal(payload.max_tokens, undefined);
    assert.equal(payload.max_completion_tokens, 4096);

    // stream_options.include_usage requested on streaming
    assert.deepEqual(payload.stream_options, { include_usage: true });

    // prompt_cache_key NOT injected without an explicit cacheKey (§4.4 cache row)
    assert.equal(payload.prompt_cache_key, undefined);
  });

  it("is idempotent — the fail-closed second overlay pass is a no-op", () => {
    const once = compactionPayload();
    normalizeKimiPayload(once, ctx());
    const twice = structuredClone(once);
    normalizeKimiPayload(twice, ctx());
    assert.deepEqual(twice, once, "re-normalizing an already-normalized wire changes nothing");
  });

  // "Provably cannot reach the wire via compaction": a compaction turn routes
  // through applyKimiPayloadMutations (the overlay's fail-closed first pass), so
  // an unsupported image surviving into the compacted history is gated to a text
  // notice there — even with no uploader present.
  it("gates an unsupported image carried in a compaction payload (no uploader)", async () => {
    const bmp = Buffer.alloc(64);
    bmp.write("BM", 0, "latin1"); // sniffs image/bmp -> refused
    const payload = compactionPayload();
    (payload.messages as JsonRecord[])[4].content = [
      { type: "text", text: "continue" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${bmp.toString("base64")}` } },
    ];
    const fullCtx: KimiPayloadContext = { ...ctx(), api: "openai-completions" };
    await applyKimiPayloadMutations(payload, fullCtx);
    const parts = (payload.messages as JsonRecord[])[4].content as JsonRecord[];
    assert.ok(!parts.some((p) => p.type === "image_url"), "no image_url survives to the wire");
    assert.ok(
      parts.some((p) => p.type === "text" && /Image omitted/.test(p.text as string)),
      "the unsupported image became a text notice",
    );
  });
});
