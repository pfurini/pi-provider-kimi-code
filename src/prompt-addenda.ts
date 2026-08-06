// K3 system-prompt addenda mechanism (WS-L, plan PR 6). A mechanism + scaffold
// only: every addendum in KIMI_PROMPT_ADDENDA ships `enabled: false`. This
// module's catalog + data-driven family match land first (Slice A); the
// before_agent_start handler that consumes them lands in Slice B.

export type KimiModelFamily = "k3" | "kimi-for-coding";

// Data-driven family match (WS-L "a data-driven model-family match"): criteria
// live in data, never hardcoded per addendum in the handler.
export const KIMI_MODEL_FAMILIES: Record<KimiModelFamily, (modelId: string) => boolean> = {
  k3: (id) => id === "k3" || id.startsWith("k3-"),
  "kimi-for-coding": (id) => id.startsWith("kimi-for-coding"),
};

export function resolveKimiModelFamily(modelId: string): KimiModelFamily | undefined {
  for (const [family, matches] of Object.entries(KIMI_MODEL_FAMILIES) as Array<
    [KimiModelFamily, (id: string) => boolean]
  >) {
    if (matches(modelId)) return family;
  }
  return undefined;
}

export interface PromptAddendum {
  id: string; // stable config key
  version: string; // semver of the addendum text
  appliesTo: KimiModelFamily[];
  rationale: string[]; // per-rule rationale (WS-L "per-rule rationale")
  text: string; // the appended instruction block
}

// Upstream kimi-code caps (verified at `02d77b20d`), adopted verbatim for our
// addenda: PLUGIN_SYSTEM_PROMPT_MAX_BYTES (per field) and
// PLUGIN_SECTIONS_MAX_BYTES (aggregate per prompt build). Both measured via
// Buffer.byteLength(text, "utf8") to match upstream exactly (never .length).
export const PROMPT_ADDENDUM_MAX_BYTES = 32 * 1024;
export const PROMPT_ADDENDA_AGGREGATE_MAX_BYTES = 64 * 1024;

// Ships NON-EMPTY (R1): an empty catalog would make the `prompts` config
// section, the /kimi-settings active-addenda line, and the corpus/A-B target
// all vacuous simultaneously. Off-by-default content never reaches a wire, so
// shipping a candidate is safe. This is original text (no Moonshot K3
// guidance exists upstream to mirror, R8) and is deliberately conservative.
export const KIMI_PROMPT_ADDENDA: readonly PromptAddendum[] = [
  {
    id: "k3-tool-grounding",
    version: "0.1.0",
    appliesTo: ["k3"],
    rationale: [
      "Unproven — ships OFF pending A/B evidence (WS-L, D9); enable only after a corpus run beats sampling noise with a non-K3 control.",
    ],
    text: [
      "When you need to read or edit a file, always call the appropriate tool first;",
      "never reproduce or guess file contents from memory. Do not report a file edit,",
      "write, or command as having succeeded unless a tool result confirms it. If a",
      "tool call fails or returns an error, surface that failure to the user instead",
      "of assuming the operation succeeded.",
    ].join(" "),
  },
];
