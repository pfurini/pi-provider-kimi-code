import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeKimiToolCallIds } from "../src/tool-call-id.ts";
import type { JsonRecord } from "../src/payload.ts";

// 64-char tool-call-id cap (plan PR 5, §4.4; R4). Reuses the vendored
// normalizeToolCallIdsForProvider via a wire<->kosong bridge scoped to the
// openai-completions transport, where the server enforces the 64-char limit.
// Upstream policy: kimi.ts:88-91 (sanitizeToolCallId(id, 64), maxLength 64).

function assistant(id: string): JsonRecord {
  return { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: {} }] };
}
function toolResult(id: string): JsonRecord {
  return { role: "tool", tool_call_id: id, content: "ok" };
}

describe("normalizeKimiToolCallIds (64-char cap, wire<->kosong bridge)", () => {
  it("truncates ids longer than 64 chars and sanitizes unsafe characters", () => {
    const rawId = `call/${"a".repeat(80)}`;
    const payload: JsonRecord = { messages: [assistant(rawId)] };
    normalizeKimiToolCallIds(payload);

    const id = ((payload.messages as JsonRecord[])[0].tool_calls as JsonRecord[])[0].id as string;
    assert.ok(id.length <= 64, `id length ${id.length} must be <= 64`);
    assert.doesNotMatch(id, /[^a-zA-Z0-9_-]/, "unsafe chars must be sanitized to _");
  });

  it("keeps assistant tool_calls[].id consistent with the tool result tool_call_id", () => {
    const rawId = `x${"y".repeat(80)}`;
    const payload: JsonRecord = { messages: [assistant(rawId), toolResult(rawId)] };
    normalizeKimiToolCallIds(payload);

    const assistantId = ((payload.messages as JsonRecord[])[0].tool_calls as JsonRecord[])[0]
      .id as string;
    const toolId = (payload.messages as JsonRecord[])[1].tool_call_id as string;
    assert.equal(assistantId, toolId);
    assert.ok(assistantId.length <= 64);
  });

  it("keeps ids unique when truncation would collide", () => {
    const base = "z".repeat(70);
    const idA = `${base}AAA`;
    const idB = `${base}BBB`;
    const payload: JsonRecord = {
      messages: [assistant(idA), assistant(idB)],
    };
    normalizeKimiToolCallIds(payload);

    const a = ((payload.messages as JsonRecord[])[0].tool_calls as JsonRecord[])[0].id as string;
    const b = ((payload.messages as JsonRecord[])[1].tool_calls as JsonRecord[])[0].id as string;
    assert.notEqual(a, b, "collided truncations must be made unique");
    assert.ok(a.length <= 64 && b.length <= 64);
  });

  it("leaves already-short ids untouched and is idempotent", () => {
    const payload: JsonRecord = { messages: [assistant("call_abc"), toolResult("call_abc")] };
    normalizeKimiToolCallIds(payload);
    const first = structuredClone(payload);
    normalizeKimiToolCallIds(payload);
    assert.deepEqual(payload, first);
    assert.equal(
      ((payload.messages as JsonRecord[])[0].tool_calls as JsonRecord[])[0].id as string,
      "call_abc",
    );
  });

  it("is a no-op when there are no messages", () => {
    const payload: JsonRecord = { model: "kimi" };
    normalizeKimiToolCallIds(payload);
    assert.deepEqual(payload, { model: "kimi" });
  });
});
