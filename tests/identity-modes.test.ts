/**
 * D5 identity truth table (plan PR 4). The data module in src/identity-modes.ts
 * is the single source of truth for the identity middleware (Commit 7) and the
 * docs/identity-truth-table.md doc. This suite pins its shape: a descriptor for
 * every (mode × request class) pair, and native ≡ minimal for every class
 * except chat (reconciliation §5.2).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { KIMI_CODE_USER_AGENT, PROVIDER_VERSION } from "../src/constants.ts";
import {
  IDENTITY_MODES,
  IDENTITY_TABLE,
  REQUEST_CLASSES,
  identityDescriptorFor,
} from "../src/identity-modes.ts";

const PI_UA = `pi-provider-kimi-code/${PROVIDER_VERSION}`;

describe("D5 identity truth table", () => {
  it("has a descriptor for every (mode × request class) pair", () => {
    for (const mode of IDENTITY_MODES) {
      for (const requestClass of REQUEST_CLASSES) {
        const descriptor = identityDescriptorFor(mode, requestClass);
        assert.strictEqual(descriptor, IDENTITY_TABLE[mode][requestClass]);
        assert.ok(descriptor, `missing descriptor for ${mode}/${requestClass}`);
      }
    }
  });

  it("kimi-code-compatible sends the full upstream identity for every class", () => {
    for (const requestClass of REQUEST_CLASSES) {
      const descriptor = identityDescriptorFor("kimi-code-compatible", requestClass);
      assert.equal(descriptor.userAgent, KIMI_CODE_USER_AGENT);
      assert.equal(descriptor.mshIdentity, true);
    }
  });

  it("minimal sends the Pi-specific UA and no X-Msh-* for every class", () => {
    for (const requestClass of REQUEST_CLASSES) {
      const descriptor = identityDescriptorFor("minimal", requestClass);
      assert.equal(descriptor.userAgent, PI_UA);
      assert.equal(descriptor.mshIdentity, false);
    }
  });

  it("native chat defers to the model/provider (no UA, no X-Msh-*)", () => {
    const chat = identityDescriptorFor("native", "chat");
    assert.equal(chat.userAgent, null);
    assert.equal(chat.mshIdentity, false);
  });

  it("native ≡ minimal for every class except chat", () => {
    for (const requestClass of REQUEST_CLASSES) {
      const native = identityDescriptorFor("native", requestClass);
      const minimal = identityDescriptorFor("minimal", requestClass);
      if (requestClass === "chat") {
        assert.notDeepEqual(native, minimal, "native/chat must differ from minimal/chat");
      } else {
        assert.deepEqual(
          native,
          minimal,
          `native/${requestClass} must equal minimal/${requestClass}`,
        );
      }
    }
  });
});
