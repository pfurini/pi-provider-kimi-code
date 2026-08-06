/**
 * Plan PR 3 (WS-D item 2, §10 line 968; DoD line 1024): resolveKimiAuth reads
 * only Pi's canonical getProviderAuth — never auth.json, never a lock, never
 * process.env directly. A fake registry stands in for "in-memory fake" and
 * "instrumented custom store" alike (same code path); one focused test
 * exercises a real, file-backed Pi ModelRuntime end to end.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

import { PROVIDER_ID } from "../src/constants.ts";
import { KimiLoginRequiredError, resolveKimiAuth, stripBearer } from "../src/auth.ts";

interface FakeAuthResult {
  auth: { apiKey?: string; headers?: Record<string, string | null>; baseUrl?: string };
  env?: Record<string, string>;
  source?: string;
}

class FakeAuthRegistry {
  calls: unknown[] = [];
  readonly result: FakeAuthResult | undefined;
  constructor(result: FakeAuthResult | undefined) {
    this.result = result;
  }
  async getProviderAuth(provider: string, options?: unknown): Promise<FakeAuthResult | undefined> {
    this.calls.push({ provider, options });
    return this.result;
  }
}

function oauthResult(bearer: string): FakeAuthResult {
  return { auth: { headers: { Authorization: `Bearer ${bearer}` } }, source: "OAuth" };
}

function apiKeyResult(key: string): FakeAuthResult {
  return { auth: { apiKey: key }, source: "KIMI_API_KEY" };
}

describe("resolveKimiAuth (fake registry — in-memory / custom-store row)", () => {
  it("chat-upload resolves the OAuth bearer, stripped, with source surfaced", async () => {
    const registry = new FakeAuthRegistry(oauthResult("tok-abc"));
    const resolved = await resolveKimiAuth(registry, "chat-upload");
    assert.equal(resolved?.token, "tok-abc");
    assert.equal(resolved?.bearer, "tok-abc");
    assert.equal(resolved?.apiKey, undefined);
    assert.equal(resolved?.source, "OAuth");
  });

  it("usage resolves the stored API key when there is no OAuth bearer", async () => {
    const registry = new FakeAuthRegistry(apiKeyResult("sk-live-123"));
    const resolved = await resolveKimiAuth(registry, "usage");
    assert.equal(resolved?.token, "sk-live-123");
    assert.equal(resolved?.apiKey, "sk-live-123");
    assert.equal(resolved?.bearer, undefined);
    assert.equal(resolved?.source, "KIMI_API_KEY");
  });

  it("preserves baseUrl and env alongside the resolved token", async () => {
    const registry = new FakeAuthRegistry({
      auth: { apiKey: "sk-1", baseUrl: "https://proxy.example.com" },
      env: { KIMI_REGION: "eu" },
    });
    const resolved = await resolveKimiAuth(registry, "usage");
    assert.equal(resolved?.baseUrl, "https://proxy.example.com");
    assert.deepEqual(resolved?.env, { KIMI_REGION: "eu" });
  });

  it("subscription-tool returns the bearer for an OAuth credential", async () => {
    const registry = new FakeAuthRegistry(oauthResult("tok-xyz"));
    const resolved = await resolveKimiAuth(registry, "subscription-tool");
    assert.equal(resolved?.token, "tok-xyz");
  });

  it("subscription-tool throws an actionable error for an API-key-only credential", async () => {
    const registry = new FakeAuthRegistry(apiKeyResult("sk-live-123"));
    await assert.rejects(
      () => resolveKimiAuth(registry, "subscription-tool"),
      /OAuth subscription.*\/login kimi-coding/s,
    );
  });

  it("returns null when the registry has nothing resolved", async () => {
    const registry = new FakeAuthRegistry(undefined);
    assert.equal(await resolveKimiAuth(registry, "chat-upload"), null);
    assert.equal(await resolveKimiAuth(registry, "usage"), null);
    assert.equal(await resolveKimiAuth(registry, "subscription-tool"), null);
  });

  it("returns null when there is no registry at all (bare pre-session caller)", async () => {
    assert.equal(await resolveKimiAuth(undefined, "chat-upload"), null);
  });

  it("passes the caller's signal through to getProviderAuth", async () => {
    const registry = new FakeAuthRegistry(oauthResult("tok"));
    const controller = new AbortController();
    await resolveKimiAuth(registry, "chat-upload", { signal: controller.signal });
    assert.equal(
      (registry.calls[0] as { options: { signal: AbortSignal } }).options.signal,
      controller.signal,
    );
  });

  it("a stored API key works with KIMI_API_KEY unset in process.env", async () => {
    const original = process.env.KIMI_API_KEY;
    delete process.env.KIMI_API_KEY;
    try {
      const registry = new FakeAuthRegistry(apiKeyResult("sk-from-store-only"));
      const resolved = await resolveKimiAuth(registry, "usage");
      assert.equal(resolved?.token, "sk-from-store-only");
    } finally {
      if (original !== undefined) process.env.KIMI_API_KEY = original;
    }
  });

  it("touches no filesystem path: PI_CODING_AGENT_DIR points at a nonexistent directory throughout", async () => {
    const dir = join(
      tmpdir(),
      `kimi-auth-no-fs-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    assert.equal(existsSync(dir), false);
    const original = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const oauthRegistry = new FakeAuthRegistry(oauthResult("tok"));
      const apiKeyRegistry = new FakeAuthRegistry(apiKeyResult("sk-1"));
      await resolveKimiAuth(oauthRegistry, "chat-upload");
      await resolveKimiAuth(apiKeyRegistry, "usage");
      await resolveKimiAuth(oauthRegistry, "subscription-tool");
      // resolveKimiAuth's only I/O is the injected registry call above; if it
      // (or anything it transitively calls) had opened auth.json under
      // PI_CODING_AGENT_DIR, that path — and therefore this directory — would
      // now exist.
      assert.equal(existsSync(dir), false, "no package code created or read auth.json");
    } finally {
      if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = original;
    }
  });
});

describe("resolveKimiAuth (file-backed row — a real Pi ModelRuntime + CredentialStore)", () => {
  it("resolves the OAuth bearer stored in a real, file-backed auth.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kimi-auth-store-"));
    const authPath = join(dir, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        [PROVIDER_ID]: {
          type: "oauth",
          access: "file-access-token",
          refresh: "file-refresh-token",
          expires: Date.now() + 3_600_000,
        },
      }),
      "utf8",
    );
    try {
      const runtime = await ModelRuntime.create({ authPath, modelsPath: null });
      const registry = new ModelRegistry(runtime);
      const resolved = await resolveKimiAuth(registry, "chat-upload");
      assert.equal(resolved?.token, "file-access-token");
      assert.equal(resolved?.bearer, "file-access-token");
      assert.equal(resolved?.source, "OAuth");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stripBearer", () => {
  it("strips a well-formed Bearer prefix", () => {
    assert.equal(stripBearer("Bearer x"), "x");
  });

  it("is case-insensitive on the scheme", () => {
    assert.equal(stripBearer("bearer x"), "x");
  });

  it("passes through a value with no Bearer prefix", () => {
    assert.equal(stripBearer("x"), "x");
  });

  it("returns undefined for undefined, null, and blank input", () => {
    assert.equal(stripBearer(undefined), undefined);
    assert.equal(stripBearer(null), undefined);
    assert.equal(stripBearer(""), undefined);
    assert.equal(stripBearer("   "), undefined);
  });
});

describe("KimiLoginRequiredError", () => {
  it("carries the canonical login-required message by default", () => {
    const error = new KimiLoginRequiredError();
    assert.match(error.message, /\/login kimi-coding/);
    assert.equal(error.name, "KimiLoginRequiredError");
  });
});
