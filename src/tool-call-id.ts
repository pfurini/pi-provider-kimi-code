// 64-char tool-call-id cap (plan PR 5, §4.4; R4). The Moonshot kimi override
// transport (openai-completions) rejects tool-call ids longer than 64 chars.
// This bridges our OpenAI Chat Completions wire payload
// (messages[].tool_calls[].id, messages[].tool_call_id) to the vendored kosong
// Message shape and reuses normalizeToolCallIdsForProvider verbatim, so a tool
// result's tool_call_id stays consistent with the renamed assistant
// tool_calls[].id and truncation collisions are made unique. Upstream policy:
// kimi.ts:88-91.

import type { JsonRecord } from "./payload.ts";
import {
  normalizeToolCallIdsForProvider,
  sanitizeToolCallId,
} from "./vendor/kimi-code/kosong/provider/bases/tool-call-id.ts";
import type { Message } from "./vendor/kimi-code/kosong/contract/message.ts";
import type { ToolCallIdPolicy } from "./vendor/kimi-code/kosong/contract/provider.ts";

// Local copy to avoid a runtime import cycle with payload.ts (which imports
// this module). Kept identical to payload.ts's isRecord.
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const KIMI_TOOL_CALL_ID_POLICY: ToolCallIdPolicy = {
  normalize: (id: string) => sanitizeToolCallId(id, 64),
  maxLength: 64,
};

// Rewrites tool-call ids in place across the whole conversation. Idempotent:
// an already-sanitized, <=64-char id maps to itself.
export function normalizeKimiToolCallIds(payload: JsonRecord): void {
  if (!Array.isArray(payload.messages)) return;
  const wireMessages = payload.messages.filter(isRecord);
  if (wireMessages.length === 0) return;

  // Bridge each wire message to the kosong Message shape, preserving 1:1 index
  // correspondence with wireMessages so the rewrite can be applied positionally.
  const bridges: Message[] = wireMessages.map((message) => {
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls
          .filter(isRecord)
          .map((tc) => ({ id: typeof tc.id === "string" ? tc.id : "" }))
      : [];
    const toolCallId = typeof message.tool_call_id === "string" ? message.tool_call_id : undefined;
    return { toolCalls, toolCallId };
  });

  const normalized = normalizeToolCallIdsForProvider(bridges, KIMI_TOOL_CALL_ID_POLICY);

  wireMessages.forEach((message, i) => {
    const bridge = normalized[i];
    if (Array.isArray(message.tool_calls)) {
      let j = 0;
      for (const tc of message.tool_calls) {
        if (!isRecord(tc)) continue;
        const newId = bridge.toolCalls[j]?.id;
        if (typeof newId === "string" && typeof tc.id === "string") tc.id = newId;
        j++;
      }
    }
    if (typeof message.tool_call_id === "string" && typeof bridge.toolCallId === "string") {
      message.tool_call_id = bridge.toolCallId;
    }
  });
}
