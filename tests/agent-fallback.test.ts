/**
 * WS-Q capability-probe activation gate (D1 fork-only) and, as the sub-plan's
 * slices land, the canonical-API / no-global-mutation / session-resume
 * assertions from plan §10's tests/agent-fallback.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { piForkCapabilities } from "@earendil-works/pi-coding-agent";
import { assertKimiForkCapabilities } from "../src/fork-capabilities.ts";

describe("assertKimiForkCapabilities", () => {
  it("throws an actionable error naming the fork requirement when caps is undefined", () => {
    assert.throws(
      () => assertKimiForkCapabilities(undefined),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("composed-default-stream-fn") &&
        /fork/i.test(error.message),
    );
  });

  it("throws when caps is present but lacks the marker", () => {
    assert.throws(
      () => assertKimiForkCapabilities(new Set(["some-other-capability"])),
      (error: unknown) =>
        error instanceof Error && error.message.includes("composed-default-stream-fn"),
    );
  });

  it("resolves cleanly when caps has the marker", () => {
    assert.doesNotThrow(() => assertKimiForkCapabilities(new Set(["composed-default-stream-fn"])));
  });
});

describe("installed Pi build (guards dev/CI runs against the fork)", () => {
  it("exposes piForkCapabilities containing composed-default-stream-fn", () => {
    assert.ok(piForkCapabilities, "expected piForkCapabilities to be exported by the fork build");
    assert.ok(piForkCapabilities.has("composed-default-stream-fn"));
  });
});
