/**
 * Live server-contract probes (plan PR 1). Opt-in: they hit api.kimi.com and need a
 * real credential, so every test is skipped unless KIMI_LIVE=1 and a bearer token is
 * provided via KIMI_LIVE_BEARER (or an API key via KIMI_API_KEY).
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
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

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
    assert.equal(
      response.status,
      200,
      `identity probe rejected: ${response.status} ${await response.text()}`,
    );
    const body = (await response.json()) as { data?: unknown[] };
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
      assert.equal(
        response.status,
        200,
        `upload rejected: ${response.status} ${await response.text()}`,
      );
      const body = (await response.json()) as { id?: string };
      assert.ok(
        typeof body.id === "string" && body.id.length > 0,
        `upload returned an id (ms://<id> reference): ${JSON.stringify(body)}`,
      );
    },
  );
});
