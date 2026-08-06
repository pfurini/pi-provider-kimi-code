/**
 * Local shim (OUR code) for the `#/kosong/contract/provider` type surface the
 * vendored `tool-call-id.ts` imports.
 */

export interface ToolCallIdPolicy {
  normalize: (id: string) => string;
  maxLength?: number;
}
