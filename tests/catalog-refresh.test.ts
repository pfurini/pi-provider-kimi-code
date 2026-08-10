// WS-C (plan PR 8): store-backed refreshModels implementing the fork
// RefreshModelsContext contract. See docs/plans/native-pi-0.82-companion-integration.md
// §4.2/§8 and the PR 8 sub-plan for the acceptance mapping.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  Credential,
  ModelsPublication,
  ModelsStoreEntry,
  RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { OVERRIDE_KIMI_API } from "../src/constants.ts";
import {
  CATALOG_FRESHNESS_TTL_MS,
  createKimiRefreshModels,
  isCompatibleStoredModel,
  storedModelsToExtras,
} from "../src/catalog.ts";
import { applyKimiOAuthExtrasToModel, buildOverrideModels } from "../src/models.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";

// Mirrors FakeOAuthRegistry in tests/error-contracts.test.ts:96 (same
// rejectedAccessToken short-circuit + serialized-queue design). Kept as a
// local copy rather than imported: node's test runner treats each
// tests/*.test.ts file as its own module graph, and importing another test
// file would re-register (and re-run) its describe/it blocks under this
// file too.
class FakeOAuthRegistry {
  private readonly initialToken: string;
  private token: string;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  refreshNetworkCalls = 0;
  // Step 2 pin: forcing a refresh through this fake only ever rotates the
  // OAuth token — it never mutates a stored api_key credential, mirroring
  // the fork's real getProviderAuth (an api_key credential has nothing to
  // refresh).
  rotatesOAuthOnly = false;

  constructor(initialToken = "tok-0") {
    this.initialToken = initialToken;
    this.token = initialToken;
  }

  async getProviderAuth(
    _provider: string,
    options?: { forceOAuthRefresh?: boolean; rejectedAccessToken?: string; signal?: AbortSignal },
  ): Promise<{ auth: { headers: { Authorization: string } }; source: string }> {
    options?.signal?.throwIfAborted();
    if (!options?.forceOAuthRefresh) {
      return { auth: { headers: { Authorization: `Bearer ${this.token}` } }, source: "OAuth" };
    }
    if (this.rotatesOAuthOnly) {
      // Stand-in for "the store holds an api_key credential; a forced OAuth
      // refresh has nothing to rotate" — hand back the same token untouched.
      return { auth: { headers: { Authorization: `Bearer ${this.token}` } }, source: "OAuth" };
    }
    const run = this.queue.then(async () => {
      options.signal?.throwIfAborted();
      if (options.rejectedAccessToken !== this.token) {
        return this.token; // another caller already rotated it — short-circuit
      }
      this.refreshNetworkCalls++;
      this.generation++;
      // Derived from the initial token (not a bare "tok-<n>" literal) so a
      // custom initialToken can never collide with a rotated value.
      this.token = `${this.initialToken}-r${this.generation}`;
      return this.token;
    });
    this.queue = run.catch(() => undefined);
    const token = await run;
    return { auth: { headers: { Authorization: `Bearer ${token}` } }, source: "OAuth" };
  }
}

type FetchCall = { url: string; init?: RequestInit };

function mockFetch(responder: (call: FetchCall) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const call: FetchCall = { url, init };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

let mock: ReturnType<typeof mockFetch> | undefined;

afterEach(() => {
  mock?.restore();
  mock = undefined;
});

function nativeSnapshot(): readonly Model<Api>[] {
  return kimiCodingProvider().getModels();
}

function makeState(overrides: Partial<KimiRuntimeState> = {}): KimiRuntimeState {
  const config = DEFAULT_KIMI_CODE_CONFIG;
  return {
    cwd: "/tmp/kimi-catalog-refresh",
    config,
    resolvedModel: { ...config.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: true,
    nativeSnapshot: nativeSnapshot(),
    catalogSource: "native",
    ...overrides,
  };
}

interface FakeContextResult {
  context: RefreshModelsContext;
  publishCalls: ModelsPublication[];
  store: { entry?: ModelsStoreEntry };
}

function fakeContext(
  overrides: {
    credential?: Credential | null;
    stored?: ModelsStoreEntry;
    allowNetwork?: boolean;
    force?: boolean;
    signal?: AbortSignal;
    publishResult?: boolean;
  } = {},
): FakeContextResult {
  const store: { entry?: ModelsStoreEntry } = overrides.stored ? { entry: overrides.stored } : {};
  const publishCalls: ModelsPublication[] = [];
  const publishResult = overrides.publishResult ?? true;
  const credential: Credential | undefined =
    overrides.credential === null
      ? undefined
      : (overrides.credential ??
        ({
          type: "oauth",
          access: "tok-1",
          refresh: "r-1",
          expires: Date.now() + 1e6,
        } as Credential));
  const context: RefreshModelsContext = {
    credential,
    stored: overrides.stored,
    async publish(publication: ModelsPublication) {
      publishCalls.push(publication);
      if (publication.persist === null) store.entry = undefined;
      else if (publication.persist !== undefined) store.entry = publication.persist;
      if (publishResult) publication.update?.();
      return publishResult;
    },
    allowNetwork: overrides.allowNetwork ?? false,
    force: overrides.force,
    signal: overrides.signal ?? new AbortController().signal,
  };
  return { context, publishCalls, store };
}

function catalogBody(entries: Record<string, unknown>[]): unknown {
  return { data: entries };
}

// The transient-failure contract (issue C): the refresh rejects, and exactly one
// publish advanced checkedAt while the last valid snapshot (models, and etag when
// stored) is preserved — the storm-stopping bump landed without clobbering the
// cache.
async function assertFailurePersistsAndThrows(
  pending: Promise<unknown>,
  publishCalls: ModelsPublication[],
  stored?: ModelsStoreEntry,
): Promise<void> {
  await assert.rejects(pending, /kimi catalog refresh/);
  assert.equal(publishCalls.length, 1, "exactly one storm-stopping checkedAt bump");
  const persist = publishCalls[0]!.persist as ModelsStoreEntry;
  assert.equal(typeof persist.checkedAt, "number", "checkedAt advanced");
  if (stored?.checkedAt !== undefined) {
    assert.ok(persist.checkedAt! >= stored.checkedAt, "checkedAt not moved backwards");
  }
  assert.deepEqual(persist.models, stored?.models ?? [], "the last valid snapshot is preserved");
  if (stored?.etag !== undefined) assert.equal(persist.etag, stored.etag, "etag preserved");
}

describe("createKimiRefreshModels — offline restore (allowNetwork:false)", () => {
  it("no stored entry: returns pure native clone, zero fetches, zero publishes", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => {
      throw new Error("must not fetch");
    });
    const { context, publishCalls } = fakeContext({ allowNetwork: false });

    const result = await refreshModels(context);

    assert.equal(mock.calls.length, 0);
    assert.equal(publishCalls.length, 0);
    for (const model of result) {
      assert.equal(model.api, OVERRIDE_KIMI_API);
    }
    assert.equal(state.catalogSource, "native");
  });

  it("with a valid stored entry: returns override models derived from the cache, catalogSource=cached", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    const extras: Record<string, Record<string, unknown>> = {
      k3: { wireModelId: "k3", modelDisplay: "K3 Live" },
    };
    const nativeShaped = state.nativeSnapshot!.map((m) =>
      applyKimiOAuthExtrasToModel(
        m,
        extras[m.id] ?? {},
        DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap,
      ),
    );
    mock = mockFetch(() => {
      throw new Error("must not fetch");
    });
    const { context, publishCalls } = fakeContext({
      allowNetwork: false,
      stored: { models: nativeShaped, etag: '"abc"', checkedAt: Date.now() },
    });

    const result = await refreshModels(context);

    assert.equal(mock.calls.length, 0);
    assert.equal(publishCalls.length, 0);
    assert.equal(state.catalogSource, "cached");
    const k3 = result.find((m) => m.id === "k3");
    assert.equal(k3?.name, "K3 Live");
  });

  it("returns [] when no native snapshot has been captured yet", async () => {
    const state = makeState({ nativeSnapshot: undefined });
    const refreshModels = createKimiRefreshModels(state);
    const { context } = fakeContext({ allowNetwork: false });

    const result = await refreshModels(context);
    assert.deepEqual(result, []);
  });
});

describe("createKimiRefreshModels — online refresh (allowNetwork:true)", () => {
  it("no cache, 200 with ETag/Last-Modified: one fetch, one persist of native-shaped models, catalogSource=live", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([
          { id: "kimi-for-coding", display_name: "Fresh Kimi", context_length: 999999 },
        ]),
        200,
        {
          etag: '"v1"',
          "last-modified": "Wed, 21 Oct 2020 07:28:00 GMT",
        },
      ),
    );
    const { context, publishCalls } = fakeContext({ allowNetwork: true });

    const result = await refreshModels(context);

    assert.equal(mock.calls.length, 1);
    const headers = mock.calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers["If-None-Match"], undefined);
    assert.equal(publishCalls.length, 1);
    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    assert.ok(persisted, "expected a persist payload");
    for (const model of persisted.models) {
      assert.equal(model.api, "anthropic-messages");
      assert.equal(
        (model as unknown as { baseUrl?: string }).baseUrl?.endsWith("/coding/v1"),
        false,
      );
    }
    assert.equal(persisted.etag, '"v1"');
    assert.ok(typeof persisted.checkedAt === "number");
    for (const model of result) {
      assert.equal(model.api, OVERRIDE_KIMI_API);
    }
    assert.equal(state.catalogSource, "live");
  });

  it("valid cache within TTL, force:false: zero fetches, returns cached", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => {
      throw new Error("must not fetch");
    });
    const { context } = fakeContext({
      allowNetwork: true,
      force: false,
      stored: { models: [...state.nativeSnapshot!], checkedAt: Date.now() },
    });

    await refreshModels(context);

    assert.equal(mock.calls.length, 0);
    assert.equal(state.catalogSource, "cached");
  });

  it("a failure's persisted checkedAt bump gates the next non-forced refresh (storm stopped)", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    // First refresh: a stale cache forces a fetch, the endpoint 500s → persist a
    // checkedAt bump + throw.
    mock = mockFetch(() => jsonResponse({ error: "down" }, 500));
    const stale: ModelsStoreEntry = {
      models: [...state.nativeSnapshot!],
      checkedAt: Date.now() - CATALOG_FRESHNESS_TTL_MS - 1,
    };
    const first = fakeContext({ allowNetwork: true, force: false, stored: stale });
    await assert.rejects(refreshModels(first.context), /HTTP 500/);
    assert.equal(first.publishCalls.length, 1);
    const bumped = first.publishCalls[0]!.persist as ModelsStoreEntry;
    assert.ok(bumped.checkedAt! > stale.checkedAt!, "the bump made the cache fresh again");

    // Second non-forced refresh now sees the bumped checkedAt (within TTL): the
    // freshness gate trips, so no second fetch is even attempted — without the
    // bump this would refetch and re-fail on every /model open.
    mock.restore();
    mock = mockFetch(() => {
      throw new Error("must not fetch — the freshness gate should hold");
    });
    const second = fakeContext({ allowNetwork: true, force: false, stored: bumped });
    await refreshModels(second.context);
    assert.equal(mock.calls.length, 0, "the persisted bump gates the immediate retry");
  });

  it("same but force:true: fetches without conditional headers, persists fresh", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => jsonResponse(catalogBody([{ id: "kimi-for-coding" }])));
    const { context, publishCalls } = fakeContext({
      allowNetwork: true,
      force: true,
      stored: { models: [...state.nativeSnapshot!], checkedAt: Date.now(), etag: '"stale-etag"' },
    });

    await refreshModels(context);

    assert.equal(mock.calls.length, 1);
    const headers = mock.calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers["If-None-Match"], undefined);
    assert.equal(headers["If-Modified-Since"], undefined);
    assert.equal(publishCalls.length, 1);
  });

  it("stale cache, force:false: fetches with If-None-Match from the stored etag", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => jsonResponse(catalogBody([{ id: "kimi-for-coding" }])));
    const { context } = fakeContext({
      allowNetwork: true,
      force: false,
      stored: {
        models: [...state.nativeSnapshot!],
        checkedAt: Date.now() - CATALOG_FRESHNESS_TTL_MS - 1,
        etag: '"old-etag"',
      },
    });

    await refreshModels(context);

    assert.equal(mock.calls.length, 1);
    const headers = mock.calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers["If-None-Match"], '"old-etag"');
  });

  it("304 response: no new-model persist, only a checkedAt bump, returns cached, catalogSource=cached", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => new Response(null, { status: 304 }));
    const stored: ModelsStoreEntry = {
      models: [...state.nativeSnapshot!],
      checkedAt: Date.now() - CATALOG_FRESHNESS_TTL_MS - 1,
      etag: '"same-etag"',
    };
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: false, stored });

    await refreshModels(context);

    assert.equal(publishCalls.length, 1);
    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    assert.equal(persisted.etag, '"same-etag"');
    assert.deepEqual(
      persisted.models.map((m) => m.id).sort(),
      stored.models.map((m) => m.id).sort(),
    );
    assert.equal(state.catalogSource, "cached");
  });

  it("pre-aborted signal: returns cached, no fetch attempted or no persist", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    const controller = new AbortController();
    controller.abort();
    mock = mockFetch(({ init }) => {
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return jsonResponse(catalogBody([{ id: "kimi-for-coding" }]));
    });
    const { context, publishCalls } = fakeContext({
      allowNetwork: true,
      force: true,
      signal: controller.signal,
      stored: { models: [...state.nativeSnapshot!], checkedAt: Date.now() },
    });

    await refreshModels(context);

    assert.equal(publishCalls.length, 0);
  });

  it("network throw (or internal timeout): persists a checkedAt bump over the snapshot, then rejects", async () => {
    // A genuine fetch failure — the caller signal is NOT aborted, so this is not
    // a cancellation. The internal CATALOG_TIMEOUT_MS deadline reaches the same
    // branch (it aborts our own controller, never context.signal), so this one
    // test covers both network-throw and timeout.
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => Promise.reject(new TypeError("network down")));
    const stored: ModelsStoreEntry = {
      models: [...state.nativeSnapshot!],
      etag: 'W/"cached"',
      checkedAt: Date.now() - 10 * 60_000,
    };
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true, stored });

    await assertFailurePersistsAndThrows(refreshModels(context), publishCalls, stored);
  });

  it("200 with an unparseable (non-JSON) body: persists a checkedAt bump, then rejects", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(
      () =>
        new Response("<html>gateway error</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const stored: ModelsStoreEntry = {
      models: [...state.nativeSnapshot!],
      checkedAt: Date.now() - 10 * 60_000,
    };
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true, stored });

    // A body-read failure persists only a checkedAt bump — never the empty
    // catalog — over the last valid snapshot.
    await assertFailurePersistsAndThrows(refreshModels(context), publishCalls, stored);
  });

  it("malformed 200 body: parses to empty, returns native clone, no crash", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => jsonResponse({ data: "nope" }));
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    const result = await refreshModels(context);

    assert.equal(publishCalls.length, 1);
    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    assert.deepEqual(
      persisted.models.map((m) => m.id).sort(),
      state.nativeSnapshot!.map((m) => m.id).sort(),
    );
    for (const model of result) assert.equal(model.api, OVERRIDE_KIMI_API);
  });

  for (const status of [401, 402, 403]) {
    it(`${status}: rejects, persists a checkedAt bump, body drained`, async () => {
      // 401 with no registry cannot rotate → 401-no-rotate branch; 402/403 fall
      // through to the generic !response.ok branch. All three persist + throw.
      const state = makeState();
      const refreshModels = createKimiRefreshModels(state);
      const response = jsonResponse({ error: "nope" }, status);
      mock = mockFetch(() => response);
      const stored: ModelsStoreEntry = {
        models: [...state.nativeSnapshot!],
        checkedAt: Date.now() - 10 * 60_000,
      };
      const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true, stored });

      await assertFailurePersistsAndThrows(refreshModels(context), publishCalls, stored);
      assert.equal(response.bodyUsed, true);
    });
  }

  it("no credential: returns cached, no fetch", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => {
      throw new Error("must not fetch");
    });
    const { context } = fakeContext({ allowNetwork: true, force: true, credential: null });

    await refreshModels(context);

    assert.equal(mock.calls.length, 0);
  });
});

describe("createKimiRefreshModels — 401 forced refresh (Step 2)", () => {
  it("401 then success: forces one refresh, retries once with the rotated token", async () => {
    const registry = new FakeOAuthRegistry("tok-1");
    const state = makeState({
      modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
    });
    const refreshModels = createKimiRefreshModels(state);
    let call = 0;
    mock = mockFetch(() => {
      call++;
      if (call === 1) return jsonResponse({ error: "unauthorized" }, 401);
      return jsonResponse(catalogBody([{ id: "kimi-for-coding", display_name: "Rotated Live" }]));
    });
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    assert.equal(mock.calls.length, 2, "exactly two fetches: the 401 and the retry");
    const retryHeaders = mock.calls[1]?.init?.headers as Record<string, string>;
    assert.equal(retryHeaders.Authorization, "Bearer tok-1-r1");
    assert.equal(registry.refreshNetworkCalls, 1);
    assert.equal(publishCalls.length, 1, "the 200 retry response is persisted/published");
    assert.equal(state.catalogSource, "live");
    assert.equal(state.modelExtras.modelDisplay, "Rotated Live");
  });

  it("401, refresh yields no new token: one fetch, no retry, rejects, persists a bump", async () => {
    const registry = new FakeOAuthRegistry("tok-1");
    registry.rotatesOAuthOnly = true;
    const state = makeState({
      modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
    });
    const refreshModels = createKimiRefreshModels(state);
    const response = jsonResponse({ error: "unauthorized" }, 401);
    mock = mockFetch(() => response);
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    await assertFailurePersistsAndThrows(refreshModels(context), publishCalls);
    assert.equal(mock.calls.length, 1, "no retry once the refresh yields the same token");
    assert.equal(response.bodyUsed, true, "the 401 body is drained even when no retry follows");
  });

  it("401 with no registry (backward-compat): one fetch, no retry, rejects, persists a bump", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    const response = jsonResponse({ error: "unauthorized" }, 401);
    mock = mockFetch(() => response);
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    await assertFailurePersistsAndThrows(refreshModels(context), publishCalls);
    assert.equal(mock.calls.length, 1);
    assert.equal(response.bodyUsed, true);
  });

  it("api_key credential 401 does not rotate: one fetch, no retry, rejects, persists a bump", async () => {
    const registry = new FakeOAuthRegistry("k-1");
    registry.rotatesOAuthOnly = true;
    const state = makeState({
      modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
    });
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => jsonResponse({ error: "unauthorized" }, 401));
    const { context, publishCalls } = fakeContext({
      allowNetwork: true,
      force: true,
      credential: { type: "api_key", key: "k-1" },
    });

    await assertFailurePersistsAndThrows(refreshModels(context), publishCalls);
    assert.equal(mock.calls.length, 1);
  });

  it("402 and 403 do not call the registry (no refresh attempted)", async () => {
    for (const status of [402, 403]) {
      const registry = new FakeOAuthRegistry("tok-1");
      const state = makeState({
        modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
      });
      const refreshModels = createKimiRefreshModels(state);
      const response = jsonResponse({ error: "nope" }, status);
      mock = mockFetch(() => response);
      const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

      await assertFailurePersistsAndThrows(refreshModels(context), publishCalls);
      assert.equal(mock.calls.length, 1, `status ${status}: exactly one fetch, no retry`);
      assert.equal(registry.refreshNetworkCalls, 0, `status ${status}: no forced refresh`);
      assert.equal(response.bodyUsed, true);
      mock.restore();
    }
  });

  it("caller abort during a hanging retry: retry attempted, cached kept, no persist", async () => {
    // The retry is aborted via the CALLER signal (context.signal), which is a
    // cancellation, not a refresh failure: keep the cached list silently, no
    // persist, no throw. (The internal CATALOG_TIMEOUT_MS deadline aborts our
    // own controller instead and would persist + throw — see the network-throw
    // test above.)
    const registry = new FakeOAuthRegistry("tok-1");
    const state = makeState({
      modelRegistry: registry as unknown as KimiRuntimeState["modelRegistry"],
    });
    const refreshModels = createKimiRefreshModels(state);
    let call = 0;
    mock = mockFetch(({ init }) => {
      call++;
      if (call === 1) return jsonResponse({ error: "unauthorized" }, 401);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    (context as { signal: AbortSignal }).signal = controller.signal;

    await refreshModels(context);

    assert.equal(mock.calls.length, 2, "the retry was attempted and then aborted");
    assert.equal(publishCalls.length, 0, "a caller cancellation must not persist");
  });
});

// Ported from the retired discoverKimiModelMetadata test suite
// (tests/discovery.test.ts, plan PR 8): parseKimiModelMetadata/
// parseCatalogResponse (src/catalog.ts) are unchanged by the refactor, so
// this pins their field-mapping fidelity against the createKimiRefreshModels
// online path instead of the deleted function.
describe("createKimiRefreshModels — server field-parsing fidelity", () => {
  it("retains metadata for every model returned by the catalog, keyed on the discovered ids", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([
          {
            id: "kimi-for-coding",
            display_name: "Kimi For Coding",
            context_length: 262144,
            supports_reasoning: true,
            supports_image_in: true,
          },
          {
            id: "kimi-for-coding-highspeed",
            display_name: "Kimi For Coding High Speed",
            context_length: 524288,
            supports_reasoning: true,
            supports_video_in: true,
            protocol: "anthropic",
            think_efforts: {
              support: true,
              valid_efforts: ["low", "high"],
              default_effort: "high",
            },
          },
          {
            id: "k3",
            display_name: "k3",
            context_length: 1048576,
            supports_thinking_type: "only",
            think_efforts: { support: true, valid_efforts: ["max"], default_effort: "max" },
          },
        ]),
      ),
    );
    const { context } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    assert.equal(state.modelExtras.wireModelId, "kimi-for-coding");
    assert.equal(state.modelExtras.contextLength, 262144);
    assert.deepEqual(state.modelExtras.modelCatalog?.["kimi-for-coding-highspeed"], {
      wireModelId: "kimi-for-coding-highspeed",
      modelDisplay: "Kimi For Coding High Speed",
      contextLength: 524288,
      supportsReasoning: true,
      supportsVideoIn: true,
      protocol: "anthropic",
      supportEfforts: ["low", "high"],
      defaultEffort: "high",
    });
    assert.deepEqual(state.modelExtras.modelCatalog?.k3, {
      wireModelId: "k3",
      modelDisplay: "k3",
      contextLength: 1048576,
      supportsThinkingType: "only",
      supportEfforts: ["max"],
      defaultEffort: "max",
    });
  });

  it("prefers supports_thinking_type over supports_reasoning when both are present", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([
          { id: "kimi-for-coding", supports_thinking_type: "only", supports_reasoning: false },
        ]),
      ),
    );
    const { context } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    assert.equal(state.modelExtras.supportsThinkingType, "only");
    assert.equal(state.modelExtras.supportsReasoning, undefined);
  });

  it("catalog protocol parsing: server 'kimi' passes through, legacy 'openai' is healed to 'kimi' (Step 4)", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([
          { id: "kimi-for-coding", protocol: "kimi" },
          { id: "k3", protocol: "openai" },
        ]),
      ),
    );
    const { context } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    assert.equal(state.modelExtras.modelCatalog?.["kimi-for-coding"]?.protocol, "kimi");
    assert.equal(
      state.modelExtras.modelCatalog?.k3?.protocol,
      "kimi",
      "a legacy server/stored 'openai' value is normalized to 'kimi', not preserved verbatim",
    );
  });

  it("ignores an unknown supports_thinking_type value and falls back to supports_reasoning", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([
          { id: "kimi-for-coding", supports_thinking_type: "maybe", supports_reasoning: true },
        ]),
      ),
    );
    const { context } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    assert.equal(state.modelExtras.supportsThinkingType, undefined);
    assert.equal(state.modelExtras.supportsReasoning, true);
  });

  it("retains a catalog model outside the native static set (excluded from the override, not the parse)", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([{ id: "k2p7-beta", display_name: "Beta K2.7", context_length: 1048576 }]),
      ),
    );
    const originalWarn = console.warn;
    console.warn = () => {};
    const { context } = fakeContext({ allowNetwork: true, force: true });
    try {
      await refreshModels(context);
    } finally {
      console.warn = originalWarn;
    }

    assert.deepEqual(state.modelExtras.modelCatalog?.["k2p7-beta"], {
      wireModelId: "k2p7-beta",
      modelDisplay: "Beta K2.7",
      contextLength: 1048576,
    });
  });
});

describe("createKimiRefreshModels — add/remove/protocol-conflict (Slice B)", () => {
  it("model remove: catalog silent on k3-256k keeps it native-metadata-shaped", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(catalogBody([{ id: "kimi-for-coding", context_length: 999999 }])),
    );
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    const result = await refreshModels(context);

    const overrideK3256k = result.find((m) => m.id === "k3-256k");
    assert.ok(overrideK3256k, "k3-256k must still be present when the catalog is silent on it");
    const nativeK3256k = state.nativeSnapshot!.find((m) => m.id === "k3-256k")!;
    assert.equal(overrideK3256k?.contextWindow, nativeK3256k.contextWindow);

    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    const persistedK3256k = persisted.models.find((m) => m.id === "k3-256k");
    assert.equal(persistedK3256k?.contextWindow, nativeK3256k.contextWindow);
  });

  it("model add: an unknown catalog id is excluded from the override list, persisted set stays native-only", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(catalogBody([{ id: "kimi-for-coding" }, { id: "k9", display_name: "K9" }])),
    );
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });
    let result: Awaited<ReturnType<typeof refreshModels>>;
    try {
      result = await refreshModels(context);
    } finally {
      console.warn = originalWarn;
    }

    assert.ok(!result.some((m) => m.id === "k9"));
    assert.ok(warnings.some((w) => w.includes("k9")));
    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    assert.deepEqual(
      persisted.models.map((m) => m.id).sort(),
      state.nativeSnapshot!.map((m) => m.id).sort(),
    );
  });

  it("protocol conflict: excluded from the override on both fresh and restore paths", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => jsonResponse(catalogBody([{ id: "k3", protocol: "anthropic" }])));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let freshResult: Awaited<ReturnType<typeof refreshModels>>;
    let publishCalls: ModelsPublication[];
    try {
      const fresh = fakeContext({ allowNetwork: true, force: true });
      freshResult = await refreshModels(fresh.context);
      publishCalls = fresh.publishCalls;
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(!freshResult.some((m) => m.id === "k3"), "fresh path excludes the conflicting model");
    // Step 3: the dropped model is UNAVAILABLE in override mode (not "left
    // native" — a single registration cannot leave one model on the native
    // path, §4.2), and the message must direct the user to switch
    // provider.mode to native to use it.
    assert.ok(
      warnings.some((w) => w.includes("k3") && w.includes("unavailable in override mode")),
      "warning states the model is unavailable in override mode",
    );
    assert.ok(
      warnings.some((w) => w.includes('provider.mode to "native"')),
      "warning tells the user how to regain the model",
    );
    assert.ok(
      !warnings.some((w) => w.includes("left native")),
      "warning must not claim the model was left native — that path is unreachable",
    );

    // Restore path: the persisted native-shaped k3 carries wireProtocol
    // "anthropic" (from applyKimiOAuthExtrasToModel), so the offline restore
    // must re-derive the same exclusion via storedModelsToExtras.
    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    const state2 = makeState();
    const refreshModels2 = createKimiRefreshModels(state2);
    console.warn = () => {};
    let restoredResult: Awaited<ReturnType<typeof refreshModels2>>;
    try {
      const restore = fakeContext({ allowNetwork: false, stored: persisted });
      restoredResult = await refreshModels2(restore.context);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(
      !restoredResult.some((m) => m.id === "k3"),
      "restore path also excludes the conflicting model",
    );
  });

  it("merge preserves limits/prices/compat while the catalog only touches display+context", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(catalogBody([{ id: "k3", display_name: "K3 Renamed", context_length: 500000 }])),
    );
    const { context } = fakeContext({ allowNetwork: true, force: true });

    const result = await refreshModels(context);

    const nativeK3 = state.nativeSnapshot!.find((m) => m.id === "k3")!;
    const overrideK3 = result.find((m) => m.id === "k3")!;
    assert.equal(overrideK3.maxTokens, nativeK3.maxTokens);
    assert.deepEqual(overrideK3.cost, nativeK3.cost);
    assert.equal(
      (overrideK3.compat as { allowEmptySignature?: boolean })?.allowEmptySignature,
      (nativeK3.compat as { allowEmptySignature?: boolean })?.allowEmptySignature,
    );
    assert.equal(
      (overrideK3.compat as { forceAdaptiveThinking?: boolean })?.forceAdaptiveThinking,
      (nativeK3.compat as { forceAdaptiveThinking?: boolean })?.forceAdaptiveThinking,
    );
    assert.equal((overrideK3.compat as { deferredToolsMode?: string })?.deferredToolsMode, "kimi");
    assert.equal(overrideK3.contextWindow, 500000);

    const nativeK3256k = state.nativeSnapshot!.find((m) => m.id === "k3-256k")!;
    const overrideK3256k = result.find((m) => m.id === "k3-256k")!;
    assert.deepEqual(overrideK3256k.cost, nativeK3256k.cost);
    assert.deepEqual(overrideK3256k.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("isCompatibleStoredModel", () => {
  it("accepts a well-shaped native model", () => {
    const [model] = nativeSnapshot();
    assert.equal(isCompatibleStoredModel(model), true);
  });

  it("rejects override-shaped entries (openai-completions api or override baseUrl)", () => {
    const [native] = nativeSnapshot();
    assert.equal(isCompatibleStoredModel({ ...native, api: "openai-completions" }), false);
    assert.equal(
      isCompatibleStoredModel({ ...native, baseUrl: "https://api.kimi.com/coding/v1" }),
      false,
    );
  });

  it("rejects entries missing required fields", () => {
    assert.equal(isCompatibleStoredModel({}), false);
    assert.equal(isCompatibleStoredModel({ id: "x", api: "anthropic-messages" }), false);
    assert.equal(
      isCompatibleStoredModel({ id: "x", api: "anthropic-messages", contextWindow: 0, cost: {} }),
      false,
    );
  });

  it("rejects entries with a missing or non-array input (discarded, not crashed on restore)", () => {
    const [native] = nativeSnapshot();
    const { input: _input, ...withoutInput } = native as unknown as Record<string, unknown>;
    assert.equal(isCompatibleStoredModel(withoutInput), false);
    assert.equal(isCompatibleStoredModel({ ...native, input: "text" }), false);
    // storedModelsToExtras is only ever fed models that passed the filter;
    // a discarded entry therefore never reaches its input.includes() reads.
  });
});

describe("storedModelsToExtras — persist ⇄ restore round-trip (Slice C)", () => {
  const reasoningMap = DEFAULT_KIMI_CODE_CONFIG.model.reasoningMap;

  it("round-trips every field except the K3 display-name special case", () => {
    const native = nativeSnapshot().find((m) => m.id === "kimi-for-coding")!;
    const meta = {
      wireModelId: "kimi-for-coding",
      modelDisplay: "Kimi For Coding Live",
      contextLength: 300000,
      supportsThinkingType: "both" as const,
      supportsImageIn: true,
      supportsVideoIn: false,
      protocol: "kimi" as const,
      supportEfforts: ["low", "high"],
      defaultEffort: "high",
    };

    const applied = applyKimiOAuthExtrasToModel(native, meta, reasoningMap);
    const restored = storedModelsToExtras([applied]);
    const invertedMeta = restored.modelCatalog?.["kimi-for-coding"];

    assert.deepEqual(invertedMeta, meta);
  });

  it('legacy stored wireProtocol "openai" is healed read-side to "kimi" (Step 4)', () => {
    // A model persisted by a prior package version carries the retired
    // "openai" wire-protocol literal on its wireProtocol extra property.
    // storedModelsToExtras -> modelToKimiModelMetadata must normalize it to
    // "kimi" rather than surfacing a value outside the current
    // KimiWireProtocol type or misreading it as a protocol conflict.
    const native = nativeSnapshot().find((m) => m.id === "kimi-for-coding")!;
    const legacyStored = { ...native, wireProtocol: "openai" };

    const restored = storedModelsToExtras([legacyStored as unknown as Model<Api>]);

    assert.equal(restored.modelCatalog?.["kimi-for-coding"]?.protocol, "kimi");
  });

  it("K3 display-name special case is documented as lossy", () => {
    const native = nativeSnapshot().find((m) => m.id === "k3")!;
    const meta = { wireModelId: "k3", modelDisplay: "k3" };
    const applied = applyKimiOAuthExtrasToModel(native, meta, reasoningMap);
    const restored = storedModelsToExtras([applied]);
    // applyKimiOAuthExtrasToModel special-cases "k3" (any case) to "Kimi K3";
    // inverting reads that back, not the original "k3".
    assert.equal(restored.modelCatalog?.k3?.modelDisplay, "Kimi K3");
  });

  it("reconstructed extras feed buildOverrideModels to the same list as the fresh path", () => {
    const snapshot = nativeSnapshot();
    // k3's display name is deliberately left untouched here: applyKimiOAuthExtrasToModel's
    // "k3" -> "Kimi K3" special case (used to build the persisted native-shaped
    // intermediate this round-trip goes through) is the one documented lossy
    // field (see the "K3 display-name special case" test above) and would
    // otherwise make this equality fail for reasons unrelated to idempotency.
    const catalog = {
      modelCatalogVersion: 1,
      modelCatalog: {
        k3: { wireModelId: "k3", contextLength: 400000 },
        "kimi-for-coding": { wireModelId: "kimi-for-coding", supportsImageIn: true },
      },
    };
    const freshList = buildOverrideModels(snapshot, catalog, reasoningMap);

    const nativeShaped = snapshot.map((m) =>
      applyKimiOAuthExtrasToModel(
        m,
        (catalog.modelCatalog as Record<string, Record<string, unknown>>)[m.id] ?? {},
        reasoningMap,
      ),
    );
    const restoredExtras = storedModelsToExtras(nativeShaped);
    const restoredList = buildOverrideModels(snapshot, restoredExtras, reasoningMap);

    assert.deepEqual(
      restoredList.map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow })),
      freshList.map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow })),
    );
  });

  it("store-shape invariant: every persisted model is native-api with no override baseUrl", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() =>
      jsonResponse(catalogBody([{ id: "kimi-for-coding", display_name: "Fresh" }])),
    );
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    const persisted = publishCalls[0]?.persist as ModelsStoreEntry;
    for (const model of persisted.models) {
      assert.equal(model.api, "anthropic-messages");
      assert.notEqual(
        (model as unknown as { baseUrl?: string }).baseUrl,
        "https://api.kimi.com/coding/v1",
      );
    }
  });

  it("never touches credential storage; persistence is exclusively via context.publish", async () => {
    const state = makeState();
    const refreshModels = createKimiRefreshModels(state);
    mock = mockFetch(() => jsonResponse(catalogBody([{ id: "kimi-for-coding" }])));
    const { context, publishCalls } = fakeContext({ allowNetwork: true, force: true });

    await refreshModels(context);

    for (const call of publishCalls) {
      const persist = call.persist as ModelsStoreEntry | null | undefined;
      assert.ok(
        !persist || !("modelCatalog" in persist),
        "no credential-shaped modelCatalog field on persist",
      );
    }
  });
});

describe("createKimiRefreshModels — integration through a real ModelRuntime (Slice D)", () => {
  it("registers refreshModels against the fork ModelRuntime and honors allowNetwork", async () => {
    const authDir = mkdtempSync(join(tmpdir(), "kimi-catalog-refresh-auth-"));
    const originalApiKey = process.env.KIMI_API_KEY;
    process.env.KIMI_API_KEY = "test-key";
    const rt = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(authDir, "auth.json"),
    });
    const snapshot = rt.getProvider("kimi-coding")!.getModels();
    const state = makeState({ nativeSnapshot: snapshot });

    rt.registerProvider("kimi-coding", {
      api: OVERRIDE_KIMI_API,
      baseUrl: "https://api.kimi.com/coding/v1",
      models: buildOverrideModels(snapshot, {}, state.config.model.reasoningMap),
      refreshModels: createKimiRefreshModels(state),
    });

    mock = mockFetch(() =>
      jsonResponse(
        catalogBody([{ id: "kimi-for-coding", display_name: "RT Live", context_length: 321000 }]),
      ),
    );

    await rt.refresh({ providers: ["kimi-coding"], allowNetwork: true, force: true });
    const liveModels = rt.getProvider("kimi-coding")!.getModels();
    const live = liveModels.find((m) => m.id === "kimi-for-coding");
    assert.equal(live?.name, "RT Live");
    assert.equal(live?.contextWindow, 321000);

    mock.restore();
    mock = mockFetch(() => {
      throw new Error("must not fetch on an offline-only refresh");
    });
    await rt.refresh({ providers: ["kimi-coding"], allowNetwork: false });
    const offlineModels = rt.getProvider("kimi-coding")!.getModels();
    const offline = offlineModels.find((m) => m.id === "kimi-for-coding");
    assert.equal(offline?.name, "RT Live", "offline refresh must restore from the persisted store");
    assert.equal(mock.calls.length, 0);

    if (originalApiKey === undefined) delete process.env.KIMI_API_KEY;
    else process.env.KIMI_API_KEY = originalApiKey;
    rmSync(authDir, { recursive: true, force: true });
  });
});
