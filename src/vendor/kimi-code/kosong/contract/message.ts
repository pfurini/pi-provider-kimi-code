/**
 * Local shim (OUR code) for the `#/kosong/contract/message` type surface the
 * vendored `tool-call-id.ts` imports. Type-only: the R4 bridge passes wire
 * objects that structurally satisfy these shapes.
 */

export interface ToolCall {
  id: string;
  [k: string]: unknown;
}

export interface Message {
  toolCalls: ToolCall[];
  toolCallId?: string;
  [k: string]: unknown;
}
