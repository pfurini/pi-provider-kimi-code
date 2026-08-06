/**
 * Live server-contract probes (plan PR 1 + PR 10). Opt-in: they hit api.kimi.com
 * and need a real credential, so every test is skipped unless KIMI_LIVE=1 and a
 * bearer token is provided via KIMI_LIVE_BEARER (or an API key via KIMI_API_KEY).
 *
 *   KIMI_LIVE=1 KIMI_LIVE_BEARER="$(…)" node --test tests/live-contracts.test.ts
 *
 * 1. Identity probe (plan D5): does the server accept an unknown UA product and
 *    X-Msh-Platform token? Upstream 0.33.0 requires every host to mint its own
 *    productName + platform, so a Pi-specific identity is the conformant pattern —
 *    this probes whether the SERVER agrees.
 * 2. Image upload contract (plan §4.5, kimi-cli#1087 regression guard): POST /files
 *    with purpose:"image" is honored on the coding endpoint and yields a file id
 *    (referenced as ms://<id> in payloads).
 * 3. Q1 /models fixture probe (plan PR 10, WS-J): GET /models still returns the
 *    documented model IDs and no per-model `protocol` field (the Q1 finding
 *    tests/fixtures/kimi-coding-v1-models.2026-07-29.json pinned — an affirmative
 *    contradiction here would mean D3 needs re-review).
 * 4. 64-char tool-call-id cap on the wire (plan PR 10, WS-J): a tool-call id
 *    normalized by the package (src/tool-call-id.ts, wire<->kosong bridge) is
 *    accepted by the real chat/completions endpoint, not just asserted offline.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { normalizeKimiToolCallIds } from "../src/tool-call-id.ts";
import type { JsonRecord } from "../src/payload.ts";

const here = dirname(fileURLToPath(import.meta.url));

const BASE = "https://api.kimi.com/coding/v1";
const bearer = process.env.KIMI_LIVE_BEARER;
const apiKey = process.env.KIMI_API_KEY;
const enabled = process.env.KIMI_LIVE === "1" && Boolean(bearer || apiKey);
const skip = enabled
  ? false
  : "live checks disabled (set KIMI_LIVE=1 and KIMI_LIVE_BEARER or KIMI_API_KEY)";

const authHeader = () => ({ Authorization: `Bearer ${bearer || apiKey}` });

// Smallest valid PNG (1x1 transparent pixel).
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("live server contracts (opt-in)", () => {
  it("accepts an unknown UA product and X-Msh-Platform token on /models", { skip }, async () => {
    const response = await fetch(`${BASE}/models`, {
      headers: {
        ...authHeader(),
        "User-Agent": "pi-provider-kimi-code-probe/0.0.0",
        "X-Msh-Platform": "pi_extension_probe",
      },
    });
    // Read the body exactly once: an `await response.text()` inside an assert
    // message is evaluated eagerly even when the assertion passes, which
    // consumed the body and broke the .json() read below.
    const text = await response.text();
    assert.equal(response.status, 200, `identity probe rejected: ${response.status} ${text}`);
    const body = JSON.parse(text) as { data?: unknown[] };
    assert.ok(Array.isArray(body.data) && body.data.length > 0, "catalog returned models");
  });

  it(
    'honors purpose:"image" uploads on the coding endpoint and returns a file id',
    { skip },
    async () => {
      const form = new FormData();
      form.append("file", new Blob([TINY_PNG], { type: "image/png" }), "probe.png");
      form.append("purpose", "image");
      const response = await fetch(`${BASE}/files`, {
        method: "POST",
        headers: authHeader(),
        body: form,
      });
      const text = await response.text();
      assert.equal(response.status, 200, `upload rejected: ${response.status} ${text}`);
      const body = JSON.parse(text) as { id?: string };
      assert.ok(
        typeof body.id === "string" && body.id.length > 0,
        `upload returned an id (ms://<id> reference): ${JSON.stringify(body)}`,
      );
    },
  );

  it(
    "GET /models matches the Q1 fixture: documented model IDs, no per-model protocol field",
    { skip },
    async () => {
      const fixture = JSON.parse(
        readFileSync(join(here, "fixtures", "kimi-coding-v1-models.2026-07-29.json"), "utf8"),
      ) as { response: { data: Array<{ id: string }> } };
      const expectedIds = fixture.response.data.map((model) => model.id);

      const response = await fetch(`${BASE}/models`, { headers: authHeader() });
      const text = await response.text();
      assert.equal(response.status, 200, `models probe rejected: ${response.status} ${text}`);
      const body = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
      assert.ok(Array.isArray(body.data), "catalog returned a data array");
      const actualIds = new Set((body.data ?? []).map((model) => model.id));
      for (const id of expectedIds) {
        assert.ok(actualIds.has(id), `Q1 fixture model id ${id} still present in the live catalog`);
      }
      for (const model of body.data ?? []) {
        assert.equal(
          model.protocol,
          undefined,
          `model ${String(model.id)} carries a protocol field — Q1/D3 needs re-review`,
        );
      }
    },
  );

  it(
    "tool-call ids the package truncates to 64 chars are accepted on the wire",
    { skip },
    async () => {
      const rawId = `call_${"a".repeat(80)}`;
      const payload: JsonRecord = {
        model: "kimi-for-coding",
        max_tokens: 16,
        messages: [
          { role: "user", content: "What is 2+2? Call the tool, then answer briefly." },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: rawId,
                type: "function",
                function: { name: "noop", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: rawId, content: "ok" },
          { role: "user", content: "Thanks, please answer now without calling any tool." },
        ],
      };
      normalizeKimiToolCallIds(payload);

      const wireBody = JSON.stringify(payload);
      const idOnWire = ((payload.messages as JsonRecord[])[1].tool_calls as JsonRecord[])[0]
        .id as string;
      assert.ok(idOnWire.length <= 64, `normalized id length ${idOnWire.length} must be <= 64`);

      const response = await fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { ...authHeader(), "Content-Type": "application/json" },
        body: wireBody,
      });
      assert.notEqual(
        response.status,
        400,
        `server rejected the normalized tool-call id: ${response.status} ${await response.text()}`,
      );
    },
  );
});
