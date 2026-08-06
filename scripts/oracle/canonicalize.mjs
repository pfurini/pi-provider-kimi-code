// Canonicalization rules for the hermetic wire-faithfulness oracle (plan PR 5,
// WS-E I8, reconciliation R7). Both the committed fixtures and the live
// override-mode wire body are passed through these rules before comparison so
// that only *semantic* wire differences surface — never key ordering or a
// $ref-vs-inline schema encoding.
//
// Rules (documented in scripts/oracle/README.md):
//   1. Recursively sort every object key (deterministic byte output).
//   2. Dereference each tool's `function.parameters` JSON Schema so a
//      `$defs`/`$ref` encoding (our dedup size post-pass, R1) compares equal to
//      the fully-inlined form upstream's `normalizeKimiToolSchema` emits.
//      `parameters` is a mandatory field and is NEVER allowlisted — deref is a
//      canonicalization, not a waiver (I13).
//   3. Volatile fields are stripped by the caller/metadata layer, not here; a
//      chat-completions request body carries no timestamps or trace ids.

/**
 * Recursively sort object keys. Arrays keep their order (order is semantic on
 * the wire). Primitives pass through.
 * @param {unknown} value
 * @returns {unknown}
 */
export function sortKeys(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys(/** @type {Record<string, unknown>} */ (value)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Resolve a local JSON-pointer ref like `#/$defs/Foo` against the root schema.
 * @param {string} ref
 * @param {Record<string, unknown>} root
 * @returns {unknown}
 */
function resolveLocalRef(ref, root) {
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  /** @type {unknown} */
  let node = root;
  for (const seg of segments) {
    if (node === null || typeof node !== "object") return undefined;
    node = /** @type {Record<string, unknown>} */ (node)[seg];
  }
  return node;
}

/**
 * Inline every local `$ref` in `schema`, dropping the `$defs`/`definitions`
 * containers once resolved. Cyclic refs are left as-is (an inlined cycle cannot
 * terminate); the corpus does not exercise them.
 * @param {unknown} schema
 * @returns {unknown}
 */
export function derefSchema(schema) {
  if (schema === null || typeof schema !== "object") return schema;
  const root = /** @type {Record<string, unknown>} */ (schema);

  /**
   * @param {unknown} node
   * @param {Set<string>} seen
   * @returns {unknown}
   */
  const walk = (node, seen) => {
    if (Array.isArray(node)) return node.map((n) => walk(n, seen));
    if (node === null || typeof node !== "object") return node;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj["$ref"];
    if (typeof ref === "string") {
      if (seen.has(ref)) return { ...obj }; // cycle guard: leave as-is
      const target = resolveLocalRef(ref, root);
      if (target !== undefined) {
        return walk(target, new Set([...seen, ref]));
      }
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, val] of Object.entries(obj)) {
      if (key === "$defs" || key === "definitions") continue;
      out[key] = walk(val, seen);
    }
    return out;
  };

  return walk(root, new Set());
}

/**
 * Canonicalize a chat-completions request body: deref every tool schema, then
 * sort all keys.
 * @param {Record<string, unknown>} body
 * @returns {Record<string, unknown>}
 */
export function canonicalizeBody(body) {
  const clone = structuredClone(body);
  const tools = clone["tools"];
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const fn =
        tool && typeof tool === "object"
          ? /** @type {Record<string, unknown>} */ (tool)["function"]
          : undefined;
      if (fn && typeof fn === "object") {
        const fnObj = /** @type {Record<string, unknown>} */ (fn);
        if (fnObj["parameters"] && typeof fnObj["parameters"] === "object") {
          fnObj["parameters"] = derefSchema(fnObj["parameters"]);
        }
      }
    }
  }
  return /** @type {Record<string, unknown>} */ (sortKeys(clone));
}
