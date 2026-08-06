import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isKimiProjectConfigApproved } from "../src/project-trust.ts";

describe("isKimiProjectConfigApproved (synchronous, plan PR 7 — fork ctx.isProjectTrusted())", () => {
  it("returns true when the ctx has no isProjectTrusted API", () => {
    assert.equal(isKimiProjectConfigApproved({}), true);
    assert.equal(isKimiProjectConfigApproved(undefined), true);
  });

  it("returns false when the current Pi session is untrusted", () => {
    assert.equal(isKimiProjectConfigApproved({ isProjectTrusted: () => false }), false);
  });

  it("returns true when the current Pi session is trusted", () => {
    assert.equal(isKimiProjectConfigApproved({ isProjectTrusted: () => true }), true);
  });

  it("fails closed when the Pi project trust callback throws", () => {
    assert.equal(
      isKimiProjectConfigApproved({
        isProjectTrusted: () => {
          throw new Error("trust unavailable");
        },
      }),
      false,
    );
  });
});
