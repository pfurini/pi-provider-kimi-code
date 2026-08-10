/**
 * WS-L (plan PR 6): the K3 system-prompt addenda mechanism. This PR ships a
 * mechanism + scaffold — every UNPROMOTED addendum ships `enabled: false`, so with
 * default config the effective system prompt is unchanged for every model and
 * mode. See src/prompt-addenda.ts module doc for the three documented known
 * limits (fires once per user prompt; compaction/summarization bypass it;
 * ordering vs other prompt-modifying extensions is not guaranteed).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { PROVIDER_ID } from "../src/constants.ts";
import {
  KIMI_MODEL_FAMILIES,
  KIMI_PROMPT_ADDENDA,
  PROMPT_ADDENDA_AGGREGATE_MAX_BYTES,
  PROMPT_ADDENDUM_MAX_BYTES,
  type PromptAddendum,
  buildKimiPromptAddendum,
  registerKimiPromptAddenda,
  resolveKimiModelFamily,
} from "../src/prompt-addenda.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

function makeState(overrides: Partial<KimiRuntimeState> = {}): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-prompt-addenda",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: false,
    ...overrides,
  };
}

const model = (overrides: Partial<Model<Api>> = {}): Model<Api> =>
  ({
    id: "k3",
    name: "K3",
    api: "anthropic-messages",
    provider: PROVIDER_ID,
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 32000,
    ...overrides,
  }) as Model<Api>;

describe("catalog invariants (§1.1-1.2)", () => {
  it("ships at least one candidate addendum", () => {
    assert.ok(KIMI_PROMPT_ADDENDA.length >= 1);
  });

  it("has unique ids", () => {
    const ids = KIMI_PROMPT_ADDENDA.map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("every appliesTo entry is a known KimiModelFamily", () => {
    const known = new Set(Object.keys(KIMI_MODEL_FAMILIES));
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      for (const family of addendum.appliesTo) {
        assert.ok(known.has(family), `${addendum.id} references unknown family ${family}`);
      }
    }
  });

  it("every text is within the per-field byte cap", () => {
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      assert.ok(
        Buffer.byteLength(addendum.text, "utf8") <= PROMPT_ADDENDUM_MAX_BYTES,
        `${addendum.id} exceeds PROMPT_ADDENDUM_MAX_BYTES`,
      );
    }
  });

  it("every candidate ships off-by-default with a rationale", () => {
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      assert.ok(addendum.rationale.length > 0, `${addendum.id} must carry a rationale`);
      assert.ok(addendum.version.length > 0, `${addendum.id} must carry a version`);
    }
  });
});

describe("DEFAULT_KIMI_CODE_CONFIG.prompts (§1.3)", () => {
  it("has a key per catalog entry, enabled iff the entry is promoted", () => {
    // Promotion is per-entry and explicit: an addendum is on by default only
    // when it sets defaultEnabled, which the entry's rationale must justify
    // with evidence (D9). Everything else stays off.
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      assert.deepEqual(
        DEFAULT_KIMI_CODE_CONFIG.prompts[addendum.id],
        { enabled: addendum.defaultEnabled === true },
        addendum.id,
      );
    }
  });

  it("has exactly the catalog's ids, no extras", () => {
    assert.deepEqual(
      Object.keys(DEFAULT_KIMI_CODE_CONFIG.prompts).sort(),
      KIMI_PROMPT_ADDENDA.map((a) => a.id).sort(),
    );
  });
});

describe("resolveKimiModelFamily (data-driven match)", () => {
  it("resolves k3 family ids", () => {
    assert.equal(resolveKimiModelFamily("k3"), "k3");
    assert.equal(resolveKimiModelFamily("k3-256k"), "k3");
  });

  it("resolves kimi-for-coding family ids", () => {
    assert.equal(resolveKimiModelFamily("kimi-for-coding"), "kimi-for-coding");
    assert.equal(resolveKimiModelFamily("kimi-for-coding-highspeed"), "kimi-for-coding");
  });

  it("returns undefined for an unknown model id", () => {
    assert.equal(resolveKimiModelFamily("gpt-4"), undefined);
  });
});

// ---------------------------------------------------------------------------
// Slice B — before_agent_start mechanism (append / non-match / switch-drop /
// caps), asserted on the EFFECTIVE prompt via a faithful runner+session
// emulation (§0), never on the raw handler return.
// ---------------------------------------------------------------------------

type BeforeAgentStartHandler = (
  event: BeforeAgentStartEvent,
  ctx: Pick<ExtensionContext, "model">,
) => BeforeAgentStartEventResult | undefined;

// Capture the before_agent_start handler registered on a fake ExtensionAPI.
// `catalog`, when supplied, is injected into registerKimiPromptAddenda so
// these tests never depend on shipped content (sub-plan Slice B step 1);
// omitted only for the one test that deliberately exercises the shipped
// default (all-off) catalog.
function captureBeforeAgentStart(
  state: KimiRuntimeState,
  catalog?: readonly PromptAddendum[],
): BeforeAgentStartHandler {
  let handler: BeforeAgentStartHandler | undefined;
  const pi = {
    on(name: string, fn: BeforeAgentStartHandler) {
      if (name === "before_agent_start") handler = fn;
    },
  } as unknown as ExtensionAPI;
  if (catalog) registerKimiPromptAddenda(pi, state, catalog);
  else registerKimiPromptAddenda(pi, state);
  assert.ok(handler, "expected registerKimiPromptAddenda to register before_agent_start");
  return handler;
}

// Faithful emulation of the fork runner's before_agent_start chain
// (packages/coding-agent/src/core/extensions/runner.ts emitBeforeAgentStart):
// handlers run in order, each seeing the prior handler's accumulated
// systemPrompt; the combined result carries systemPrompt only if some handler
// modified it.
function runSystemPromptChain(
  handlers: BeforeAgentStartHandler[],
  base: { prompt: string; systemPrompt: string },
  ctx: Pick<ExtensionContext, "model">,
): { systemPrompt?: string } {
  let currentSystemPrompt = base.systemPrompt;
  let modified = false;
  for (const handler of handlers) {
    const event: BeforeAgentStartEvent = {
      type: "before_agent_start",
      prompt: base.prompt,
      systemPrompt: currentSystemPrompt,
      systemPromptOptions: {} as BeforeAgentStartEvent["systemPromptOptions"],
    };
    const result = handler(event, ctx);
    if (result?.systemPrompt !== undefined) {
      currentSystemPrompt = result.systemPrompt;
      modified = true;
    }
  }
  return { systemPrompt: modified ? currentSystemPrompt : undefined };
}

// Faithful emulation of AgentSession's apply-or-reset (agent-session.ts:1375-1402):
// a combined result with systemPrompt !== undefined applies it; otherwise the
// session resets to base — the self-clean.
function applyOrReset(base: string, combined: { systemPrompt?: string }): string {
  return combined.systemPrompt !== undefined ? combined.systemPrompt : base;
}

// Test-only fixture, never depends on shipped content (sub-plan Slice B step
// 1). Shared by the handler-level tests below (injected via the catalog
// parameter) and the pure buildKimiPromptAddendum unit tests further down.
// The one test that deliberately exercises the shipped default (all-off)
// catalog omits it.
const testAddendum: PromptAddendum = {
  id: "test-addendum",
  version: "0.0.1-test",
  appliesTo: ["k3"],
  rationale: ["test fixture, never shipped"],
  text: "TEST-ADDENDUM-TEXT",
};
const testCatalog: readonly PromptAddendum[] = [testAddendum];

function stateWithTestAddendumEnabled(): KimiRuntimeState {
  return makeState({
    config: {
      ...DEFAULT_KIMI_CODE_CONFIG,
      prompts: { [testAddendum.id]: { enabled: true } },
    },
  });
}

describe("before_agent_start mechanism (Slice B)", () => {
  it("is byte-identical for a non-Kimi provider", () => {
    const handler = captureBeforeAgentStart(stateWithTestAddendumEnabled(), testCatalog);
    const base = "BASE-PROMPT";
    const combined = runSystemPromptChain(
      [handler],
      { prompt: "hi", systemPrompt: base },
      { model: model({ provider: "openai" }) },
    );
    assert.equal(applyOrReset(base, combined), base);
  });

  it("is byte-identical for a Kimi provider on a non-matching model family", () => {
    const handler = captureBeforeAgentStart(stateWithTestAddendumEnabled(), testCatalog);
    const base = "BASE-PROMPT";
    const combined = runSystemPromptChain(
      [handler],
      { prompt: "hi", systemPrompt: base },
      { model: model({ id: "kimi-for-coding" }) }, // testAddendum only appliesTo k3
    );
    assert.equal(applyOrReset(base, combined), base);
  });

  // The shipped-content tests. The contract these pin changed on 2026-08-08:
  // it used to be "default config leaves every prompt untouched", which held
  // while the catalog was a scaffold with nothing promoted. Now that
  // k3-engineering-discipline is promoted on A/B evidence, the invariant that
  // still matters - and that these three assert - is narrower and sharper:
  // UNPROMOTED addenda contribute nothing, promotion is per-entry and
  // explicit, and nothing leaks outside the family it applies to.
  it("with shipped default config, an UNPROMOTED addendum contributes nothing", () => {
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      if (addendum.defaultEnabled === true) continue;
      assert.equal(
        DEFAULT_KIMI_CODE_CONFIG.prompts[addendum.id]?.enabled,
        false,
        `${addendum.id} has no promotion evidence and must ship disabled`,
      );
    }
  });

  it("with shipped default config, k3 gets exactly the promoted addenda", () => {
    // Deliberately uses the real shipped catalog + default config (no
    // injected catalog) — the tests that should read shipped content.
    const state = makeState({ config: { ...DEFAULT_KIMI_CODE_CONFIG } });
    const handler = captureBeforeAgentStart(state);
    const base = "BASE-PROMPT";
    const combined = runSystemPromptChain(
      [handler],
      { prompt: "hi", systemPrompt: base },
      { model: model({ id: "k3" }) },
    );
    const promoted = KIMI_PROMPT_ADDENDA.filter((a) => a.defaultEnabled === true);
    const result = applyOrReset(base, combined);
    assert.equal(result.startsWith(base), true, "must append, never replace");
    for (const a of promoted) {
      assert.equal(result.includes(a.text), true, `${a.id} is promoted and must appear`);
    }
    for (const a of KIMI_PROMPT_ADDENDA) {
      if (a.defaultEnabled === true) continue;
      assert.equal(result.includes(a.text), false, `${a.id} is unpromoted and must not appear`);
    }
  });

  it("with shipped default config, a non-k3 Kimi model still gets nothing", () => {
    // The promoted addendum appliesTo k3 only: promotion must not widen scope.
    const state = makeState({ config: { ...DEFAULT_KIMI_CODE_CONFIG } });
    const handler = captureBeforeAgentStart(state);
    const base = "BASE-PROMPT";
    const combined = runSystemPromptChain(
      [handler],
      { prompt: "hi", systemPrompt: base },
      { model: model({ id: "kimi-for-coding" }) },
    );
    assert.equal(applyOrReset(base, combined), base);
  });

  it("appends, preserving base + a prior extension's text, for an enabled matching model", () => {
    const state = stateWithTestAddendumEnabled();
    const handler = captureBeforeAgentStart(state, testCatalog);
    const base = "BASE-PROMPT";
    const withOtherExt = `${base}\n\nOTHER-EXT`;
    const combined = runSystemPromptChain(
      [handler],
      { prompt: "hi", systemPrompt: withOtherExt },
      { model: model({ id: "k3" }) },
    );
    assert.equal(applyOrReset(base, combined), `${withOtherExt}\n\n${testAddendum.text}`);
  });

  it("is order-independent: base and a stub extension's text both survive regardless of chain order", () => {
    const state = stateWithTestAddendumEnabled();
    const kimiHandler = captureBeforeAgentStart(state, testCatalog);
    const stubExt: BeforeAgentStartHandler = (event) => ({
      systemPrompt: `${event.systemPrompt}\n\nSTUB-EXT`,
    });
    const base = "BASE-PROMPT";
    const ctx = { model: model({ id: "k3" }) };

    const kimiFirst = runSystemPromptChain(
      [kimiHandler, stubExt],
      { prompt: "hi", systemPrompt: base },
      ctx,
    );
    const kimiFirstEffective = applyOrReset(base, kimiFirst);
    assert.ok(kimiFirstEffective.includes(base));
    assert.ok(kimiFirstEffective.includes("STUB-EXT"));
    assert.ok(kimiFirstEffective.includes(testAddendum.text));

    const stubFirst = runSystemPromptChain(
      [stubExt, kimiHandler],
      { prompt: "hi", systemPrompt: base },
      ctx,
    );
    const stubFirstEffective = applyOrReset(base, stubFirst);
    assert.ok(stubFirstEffective.includes(base));
    assert.ok(stubFirstEffective.includes("STUB-EXT"));
    assert.ok(stubFirstEffective.includes(testAddendum.text));
  });

  it("model switch drops the addendum: session resets to base on the next turn", () => {
    const state = stateWithTestAddendumEnabled();
    const handler = captureBeforeAgentStart(state, testCatalog);
    const base = "BASE-PROMPT";

    // Turn 1: k3, addendum enabled -> effective = base + addendum.
    const turn1 = runSystemPromptChain(
      [handler],
      { prompt: "hi", systemPrompt: base },
      { model: model({ id: "k3" }) },
    );
    assert.equal(applyOrReset(base, turn1), `${base}\n\n${testAddendum.text}`);

    // Turn 2: model switched away from k3 -> handler returns undefined ->
    // combined result has no systemPrompt -> applyOrReset yields base.
    const turn2 = runSystemPromptChain(
      [handler],
      { prompt: "hi again", systemPrompt: base },
      { model: model({ id: "kimi-for-coding" }) },
    );
    assert.equal(applyOrReset(base, turn2), base);
  });

  it("skips an oversized enabled addendum and warns once", () => {
    const originalWarn = console.warn;
    let warnCount = 0;
    console.warn = () => {
      warnCount++;
    };
    try {
      const oversized: PromptAddendum = {
        id: "oversized",
        version: "0.0.1-test",
        appliesTo: ["k3"],
        rationale: ["test fixture"],
        text: "x".repeat(PROMPT_ADDENDUM_MAX_BYTES + 1),
      };
      const config = {
        ...DEFAULT_KIMI_CODE_CONFIG,
        prompts: { [oversized.id]: { enabled: true } },
      };
      const result1 = buildKimiPromptAddendum(config, model({ id: "k3" }), [oversized]);
      const result2 = buildKimiPromptAddendum(config, model({ id: "k3" }), [oversized]);
      assert.equal(result1, undefined);
      assert.equal(result2, undefined);
      assert.equal(warnCount, 1, "oversized-field warning must be deduped across repeated calls");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("keeps addenda within the aggregate budget and skips the one that would exceed it, warning once", () => {
    const originalWarn = console.warn;
    let warnCount = 0;
    console.warn = () => {
      warnCount++;
    };
    try {
      // PROMPT_ADDENDUM_MAX_BYTES caps a single field at 32 KB and
      // PROMPT_ADDENDA_AGGREGATE_MAX_BYTES caps the aggregate at 64 KB (2x) —
      // two addenda can never trip the aggregate cap without first tripping
      // the field cap, so three are needed to isolate the aggregate check.
      // Sized so two fit within the aggregate budget but three do not, while
      // each single one stays comfortably under the per-field cap.
      const third = Math.floor(PROMPT_ADDENDA_AGGREGATE_MAX_BYTES / 3) + 200;
      const first: PromptAddendum = {
        id: "budget-first",
        version: "0.0.1-test",
        appliesTo: ["k3"],
        rationale: ["test fixture"],
        text: "a".repeat(third),
      };
      const second: PromptAddendum = {
        id: "budget-second",
        version: "0.0.1-test",
        appliesTo: ["k3"],
        rationale: ["test fixture"],
        text: "b".repeat(third),
      };
      const overflow: PromptAddendum = {
        id: "budget-overflow",
        version: "0.0.1-test",
        appliesTo: ["k3"],
        rationale: ["test fixture"],
        text: "c".repeat(third),
      };
      const config = {
        ...DEFAULT_KIMI_CODE_CONFIG,
        prompts: {
          [first.id]: { enabled: true },
          [second.id]: { enabled: true },
          [overflow.id]: { enabled: true },
        },
      };
      const catalog = [first, second, overflow];
      const expected = `${first.text}\n\n${second.text}`;
      const result1 = buildKimiPromptAddendum(config, model({ id: "k3" }), catalog);
      const result2 = buildKimiPromptAddendum(config, model({ id: "k3" }), catalog);
      assert.equal(result1, expected);
      assert.equal(result2, expected);
      assert.equal(warnCount, 1, "aggregate-budget warning must be deduped across repeated calls");
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe("buildKimiPromptAddendum (pure)", () => {
  it("only applies enabled addenda for the resolved family, joined with a blank line", () => {
    const k3Only: PromptAddendum = { ...testAddendum, id: "k3-only" };
    const otherFamily: PromptAddendum = {
      ...testAddendum,
      id: "other-family",
      appliesTo: ["kimi-for-coding"],
      text: "SHOULD-NOT-APPEAR",
    };
    const disabled: PromptAddendum = {
      ...testAddendum,
      id: "disabled-addendum",
      text: "DISABLED",
    };
    const config = {
      ...DEFAULT_KIMI_CODE_CONFIG,
      prompts: {
        [k3Only.id]: { enabled: true },
        [otherFamily.id]: { enabled: true },
        [disabled.id]: { enabled: false },
      },
    };
    const result = buildKimiPromptAddendum(config, model({ id: "k3" }), [
      k3Only,
      otherFamily,
      disabled,
    ]);
    assert.equal(result, k3Only.text);
  });

  it("returns undefined when the model id resolves to no known family", () => {
    const config = {
      ...DEFAULT_KIMI_CODE_CONFIG,
      prompts: { [testAddendum.id]: { enabled: true } },
    };
    const result = buildKimiPromptAddendum(config, model({ id: "gpt-4" }), [testAddendum]);
    assert.equal(result, undefined);
  });
});
