/**
 * WS-L (plan PR 6): the K3 system-prompt addenda catalog + config-shape group
 * (Slice A). The before_agent_start mechanism that consumes this catalog is
 * tested in the behavior group added by Slice B.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import {
  KIMI_MODEL_FAMILIES,
  KIMI_PROMPT_ADDENDA,
  PROMPT_ADDENDUM_MAX_BYTES,
  type KimiModelFamily,
  resolveKimiModelFamily,
} from "../src/prompt-addenda.ts";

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
  it("has a key per catalog entry, all disabled", () => {
    for (const addendum of KIMI_PROMPT_ADDENDA) {
      assert.deepEqual(DEFAULT_KIMI_CODE_CONFIG.prompts[addendum.id], { enabled: false });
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

// Type-level sanity: every KIMI_MODEL_FAMILIES key is a KimiModelFamily.
const _familyCheck: Record<KimiModelFamily, unknown> = KIMI_MODEL_FAMILIES;
void _familyCheck;
