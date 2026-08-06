// Type declarations for canonicalize.mjs so the TS parity test can import the
// SAME canonicalization the fixture generator uses (no divergence).
export function sortKeys(value: unknown): unknown;
export function derefSchema(schema: unknown): unknown;
export function canonicalizeBody(body: Record<string, unknown>): Record<string, unknown>;
