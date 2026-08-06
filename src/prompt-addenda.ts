// K3 system-prompt addenda mechanism (WS-L, plan PR 6). A mechanism + scaffold
// only: every addendum in KIMI_PROMPT_ADDENDA ships `enabled: false`, so with
// default config buildKimiPromptAddendum never returns text and the effective
// system prompt is unchanged for every model and mode. An addendum only ever
// gets promoted to default-on after a corpus/A-B run (src/prompt-ab.ts,
// corpus/prompt-addenda/) shows it beats sampling noise against a non-K3
// control (D9).
//
// Known limits (documented per PR-6 requirement; restated in
// corpus/prompt-addenda/README.md):
//   1. Fires once per user prompt (before_agent_start), not per model call.
//   2. Compaction/summarization bypass it: they call the stream fn directly
//      and never go through before_agent_start (§4.3).
//   3. Ordering relative to other prompt-modifying extensions is not
//      guaranteed (runner extension-registration order); append-only design
//      makes the mechanism compose correctly regardless of order.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { KimiCodeConfig } from "./config.ts";
import { PROVIDER_ID } from "./constants.ts";
import type { KimiRuntimeState } from "./runtime-state.ts";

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

// Dedup/warn state is module-level, not KimiRuntimeState (WS-F isolates
// request-shaping state; this is documentation, like the
// datasourceMigrationNoticeShown precedent in config.ts).
const warnedOnce = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  console.warn(message);
}

// Builds the appended addendum text for one prompt build. Pure: no config
// mutation, no I/O. Returns undefined whenever nothing applies (unknown model
// family, no enabled+matching addendum, or every candidate skipped by caps) —
// callers must translate "undefined" into "do not touch the prompt", never
// into an empty-string append (see registerKimiPromptAddenda).
export function buildKimiPromptAddendum(
  config: KimiCodeConfig,
  model: Pick<Model<Api>, "id">,
  catalog: readonly PromptAddendum[] = KIMI_PROMPT_ADDENDA,
): string | undefined {
  const family = resolveKimiModelFamily(model.id);
  if (!family) return undefined;

  const kept: string[] = [];
  let aggregate = 0;
  for (const addendum of catalog) {
    if (!config.prompts[addendum.id]?.enabled) continue;
    if (!addendum.appliesTo.includes(family)) continue;

    const bytes = Buffer.byteLength(addendum.text, "utf8");
    if (bytes > PROMPT_ADDENDUM_MAX_BYTES) {
      warnOnce(
        `oversize:${addendum.id}`,
        `[kimi-coding] prompt addendum "${addendum.id}" exceeds ${PROMPT_ADDENDUM_MAX_BYTES} bytes and was skipped.`,
      );
      continue;
    }
    // 64 KB aggregate = our addenda only, per prompt build; never base + addenda.
    if (aggregate + bytes > PROMPT_ADDENDA_AGGREGATE_MAX_BYTES) {
      warnOnce(
        `budget:${addendum.id}`,
        `[kimi-coding] prompt addendum "${addendum.id}" was skipped: aggregate addenda budget (${PROMPT_ADDENDA_AGGREGATE_MAX_BYTES} bytes) exceeded.`,
      );
      continue;
    }
    aggregate += bytes;
    kept.push(addendum.text);
  }

  return kept.length > 0 ? kept.join("\n\n") : undefined;
}

// Registers the before_agent_start handler that appends the effective K3
// addendum text. Gated on ctx.model (R2): this event carries no request
// model and is session-scoped, so ctx.model — the session's selected model —
// is the correct discriminator here (matches the existing image `input`/
// `context` handlers in companion.ts; the B3 "never ctx.model" rule governs
// only before_provider_request/headers, which are request-scoped).
//
// Contract (never violate):
//   - Append, never replace: always `event.systemPrompt + "\n\n" + addendum`.
//   - Return undefined, not `{ systemPrompt: event.systemPrompt }`, on every
//     non-applying path — returning the unchanged prompt would still set
//     systemPromptModified and defeat the session's reset-to-base self-clean
//     (agent-session.ts:1401-1402).
export function registerKimiPromptAddenda(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
  catalog: readonly PromptAddendum[] = KIMI_PROMPT_ADDENDA,
): void {
  pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx) => {
    if (ctx.model?.provider !== PROVIDER_ID) return undefined;
    const addendum = buildKimiPromptAddendum(state.config, ctx.model, catalog);
    if (addendum === undefined) return undefined;
    return { systemPrompt: `${event.systemPrompt}\n\n${addendum}` };
  });
}
