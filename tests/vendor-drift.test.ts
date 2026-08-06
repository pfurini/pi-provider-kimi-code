import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizeKimiToolSchema } from "../src/vendor/kimi-code/kosong/provider/providers/kimi/kimi-schema.ts";
import {
  DEFAULT_REASONING_KEY as RUNTIME_DEFAULT_REASONING_KEY,
  KNOWN_REASONING_KEYS as RUNTIME_KNOWN_REASONING_KEYS,
} from "../src/runtime-state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

interface ManifestEntry {
  upstreamPath: string;
  vendoredPath: string;
  sha256: string;
}

interface Manifest {
  pin: string;
  version: string;
  note: string;
  files: ManifestEntry[];
}

const manifest = JSON.parse(
  readFileSync(join(repoRoot, "vendor", "manifest.json"), "utf-8"),
) as Manifest;

const EXPECTED_PIN = "7c919f0376c0331d0d057ef3643c7adcc2c55802";

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("vendor drift — byte-verbatim upstream files (plan PR 5, WS-K)", () => {
  it("pins the manifest to the audited kimi-code commit", () => {
    assert.equal(manifest.pin, EXPECTED_PIN);
  });

  it("vendors exactly the six audited upstream files", () => {
    assert.equal(manifest.files.length, 6);
  });

  it("resolves #/... imports at runtime through package.json imports", async () => {
    const schema =
      await import("../src/vendor/kimi-code/kosong/provider/providers/kimi/kimi-schema.ts");
    assert.equal(typeof schema.normalizeKimiToolSchema, "function");

    const toolCallId =
      await import("../src/vendor/kimi-code/kosong/provider/bases/tool-call-id.ts");
    assert.equal(typeof toolCallId.normalizeToolCallIdsForProvider, "function");
    // Exercises BugIndicatingError + the Message/ToolCallIdPolicy type shims.
    toolCallId.sanitizeToolCallId("a/b", 64);

    const errors =
      await import("../src/vendor/kimi-code/kosong/provider/providers/kimi/kimi-errors.ts");
    // Exercises the 4-arg APIProviderQuotaExhaustedError + parse helpers shim.
    assert.equal(typeof errors.classifyKimiQuotaError, "function");
    assert.equal(errors.classifyKimiQuotaError({}), undefined);
  });

  for (const entry of manifest.files) {
    describe(entry.vendoredPath, () => {
      it("records a non-empty upstream provenance path", () => {
        assert.equal(typeof entry.upstreamPath, "string");
        assert.ok(entry.upstreamPath.length > 0);
      });

      it("matches the manifest SHA-256 on disk (byte-verbatim)", () => {
        const onDisk = sha256(join(repoRoot, entry.vendoredPath));
        assert.equal(
          onDisk,
          entry.sha256,
          `${entry.vendoredPath} drifted from the vendored checksum`,
        );
      });

      it("imports only #/... aliases, ./types, or node builtins (no rewriting, I9)", () => {
        const source = readFileSync(join(repoRoot, entry.vendoredPath), "utf-8");
        const importRe = /(?:^|\n)\s*import\s+(?:type\s+)?[^;]*?from\s+['"]([^'"]+)['"]/g;
        let match: RegExpExecArray | null;
        const specifiers: string[] = [];
        while ((match = importRe.exec(source)) !== null) {
          specifiers.push(match[1]);
        }
        for (const spec of specifiers) {
          const ok = spec.startsWith("#/") || spec === "./types" || spec.startsWith("node:");
          assert.ok(ok, `${entry.vendoredPath} imports unexpected specifier: ${spec}`);
        }
      });
    });
  }
});

// Drift tripwire for the oauth/identity.ts adapter (companion follow-up, WS-K).
// src/device.ts / constants.ts / identity-modes.ts consume this vendored module
// at runtime through the `#oauth-identity` alias, but tsc cannot typecheck it in
// the NodeNext main program: it carries `import type { DeviceHeaders } from
// './types'` (extensionless relative), which Node's strip loader drops at
// runtime but tsc rejects with TS2835. So `#oauth-identity` resolves to a
// hand-written type mirror (src/oauth-identity.d.ts) for tsc and to the real
// file at runtime. This test imports the REAL file (the type import strips away
// under `node --test`, so the load succeeds) and asserts the five consumed
// symbols exist with the shape the mirror declares — if a re-vendor changes an
// identity signature, this fails until src/oauth-identity.d.ts is updated.
describe("oauth/identity.ts adapter surface (companion follow-up, WS-K)", () => {
  // Load the REAL vendored file (not the #oauth-identity alias, which tsc types
  // via the mirror) through a non-literal specifier: tsc cannot statically
  // resolve a computed import() argument, so identity.ts never re-enters the
  // NodeNext main program (which would re-trigger TS2835 on its './types'), yet
  // Node loads it at runtime with the type import stripped. The result is `any`
  // — acceptable here because this is a runtime drift assertion, not a compile
  // check; the compile check IS the assertion (the mirror is trusted by tsc).
  const identityModuleUrl = new URL("../src/vendor/kimi-code/oauth/identity.ts", import.meta.url)
    .href;
  function loadVendoredIdentity(): Promise<Record<string, unknown>> {
    return import(identityModuleUrl) as Promise<Record<string, unknown>>;
  }

  it("exposes the runtime symbols src/oauth-identity.d.ts mirrors", async () => {
    const identity = await loadVendoredIdentity();
    assert.equal(typeof identity.createKimiUserAgent, "function");
    assert.equal(typeof identity.createKimiDeviceId, "function");
    assert.equal(typeof identity.readKimiDeviceId, "function");
    assert.equal(typeof identity.parseKimiCodeCustomHeaders, "function");
    assert.equal(identity.KIMI_CODE_PLATFORM, "kimi_code_cli");
  });

  it("createKimiUserAgent builds the mirrored <product>/<version> shape", async () => {
    const identity = await loadVendoredIdentity();
    const createKimiUserAgent = identity.createKimiUserAgent as (o: {
      productName: string;
      version: string;
    }) => string;
    assert.equal(
      createKimiUserAgent({ productName: "pi-provider-kimi-code", version: "9.9.9" }),
      "pi-provider-kimi-code/9.9.9",
    );
  });

  it("parseKimiCodeCustomHeaders splits Name: Value lines (line dialect only)", async () => {
    const identity = await loadVendoredIdentity();
    const parseKimiCodeCustomHeaders = identity.parseKimiCodeCustomHeaders as (
      env: NodeJS.ProcessEnv,
    ) => Record<string, string>;
    // The vendored parse does NOT validate names or ASCII-sanitize values — the
    // adapter re-applies that D5 safety layer on top (see src/device.ts).
    assert.deepEqual(parseKimiCodeCustomHeaders({ KIMI_CODE_CUSTOM_HEADERS: "X-A: 1" }), {
      "X-A": "1",
    });
    assert.deepEqual(parseKimiCodeCustomHeaders({}), {});
  });

  it("resolves #oauth-identity to the same runtime module the adapter imports", async () => {
    const [viaAlias, viaPath] = await Promise.all([
      import("#oauth-identity"),
      loadVendoredIdentity(),
    ]);
    assert.equal(viaAlias.createKimiDeviceId, viaPath.createKimiDeviceId);
    assert.equal(viaAlias.KIMI_CODE_PLATFORM, viaPath.KIMI_CODE_PLATFORM);
  });
});

// Contract test for the vendored tool-schema dialect (kimi-schema.ts @ pin
// 7c919f0376 / byte-identical 53c832dfd). Guards the behavior our tool-schema
// adapter depends on: deref local $refs, back-fill missing types from
// enum/const/structure, and correct a declared type that mismatches its enum.
describe("normalizeKimiToolSchema contract (kimi-schema.ts @ 53c832dfd)", () => {
  it("derefs, back-fills missing types, and corrects enum type mismatches", () => {
    const schema = {
      type: "object",
      $defs: { Color: { enum: ["red", "green"] } },
      properties: {
        color: { $ref: "#/$defs/Color" },
        count: { minimum: 1 },
        name: { const: "x" },
        wrong: { type: "number", enum: ["a", "b"] },
      },
    };

    const result = normalizeKimiToolSchema(structuredClone(schema)) as Record<string, unknown>;
    const props = result.properties as Record<string, Record<string, unknown>>;

    // deref: the local $ref is inlined and the (now unreferenced) $defs dropped.
    assert.equal(result.$defs, undefined);
    assert.deepEqual(props.color.enum, ["red", "green"]);
    assert.equal(props.color.type, "string");

    // type completion from structure / const.
    assert.equal(props.count.type, "number");
    assert.equal(props.name.type, "string");

    // mismatch correction: number declared, but the enum is strings.
    assert.equal(props.wrong.type, "string");
  });
});

// Contract test for the vendored reasoning-key dialect (reasoning-key.ts @ pin
// 7c919f0376 / byte-identical 53c832dfd; §10 "reasoning-key dialect" row, R2
// item (a)). This exercises the REAL vendored observe/outboundKey method bodies,
// pinning the semantics our runtime port mirrors. The runtime cannot import this
// file directly (its parameter-property constructor is not strip-safe), so it
// re-declares KNOWN_REASONING_KEYS/DEFAULT_REASONING_KEY in runtime-state.ts; the
// "runtime dialect constants match the vendored source" test below is the drift
// tripwire binding the two copies together.
//
// Loading mechanism: reasoning-key.ts uses a TypeScript *parameter property*
// (`constructor(private readonly _explicitKey?: string)`) which Node's strip-only
// type loader — the loader the gate runs (`node --test tests/*.test.ts`) — rejects
// at import time (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX). The file must stay
// byte-verbatim (I9), so we cannot edit it. Instead we read its bytes, patch ONLY
// that one constructor into an equivalent plain field+assignment in memory, strip
// the remaining type syntax with node:module's built-in stripTypeScriptTypes (a
// Node builtin — no network, no esbuild, gate stays flagless), and load the result
// via a data: URI. The on-disk file is untouched; the SHA-256 byte assertion above
// still guards it. This works because reasoning-key.ts is import-free; do NOT
// generalize the data-URI helper to vendored files that carry `#/` imports.
const REASONING_KEY_PATH = join(
  repoRoot,
  "src/vendor/kimi-code/kosong/provider/bases/openai/reasoning-key.ts",
);
const PARAM_PROP_CTOR = "constructor(private readonly _explicitKey?: string) {}";

interface ReasoningKeyModule {
  KNOWN_REASONING_KEYS: readonly string[];
  DEFAULT_REASONING_KEY: string;
  ReasoningKeyDialect: new (explicitKey?: string) => {
    observe(source: unknown): string | undefined;
    outboundKey(): string;
  };
}

describe("ReasoningKeyDialect contract (reasoning-key.ts @ 53c832dfd, R2 item (a))", () => {
  let mod: ReasoningKeyModule;

  before(async () => {
    const src = readFileSync(REASONING_KEY_PATH, "utf-8");
    const patched = src.replace(
      PARAM_PROP_CTOR,
      "private readonly _explicitKey?: string;\n" +
        "  constructor(_explicitKey?: string) {\n    this._explicitKey = _explicitKey;\n  }",
    );
    // Second drift tripwire: if a re-vendor reshapes the constructor line, this
    // fails loudly rather than silently testing a stale in-memory copy.
    assert.notEqual(
      patched,
      src,
      `expected the parameter-property constructor line verbatim: ${PARAM_PROP_CTOR}`,
    );
    const js = stripTypeScriptTypes(patched, { mode: "strip" });
    mod = (await import(
      "data:text/javascript," + encodeURIComponent(js)
    )) as unknown as ReasoningKeyModule;
  });

  it("pins the default outbound key to the vendored source of truth", () => {
    assert.equal(mod.DEFAULT_REASONING_KEY, "reasoning_content");
    assert.equal(mod.DEFAULT_REASONING_KEY, mod.KNOWN_REASONING_KEYS[0]);
    assert.deepEqual(mod.KNOWN_REASONING_KEYS, [
      "reasoning_content",
      "reasoning_details",
      "reasoning",
    ]);
  });

  it("runtime dialect constants are an intentional subset of the vendored source (drift tripwire)", () => {
    // The runtime observe/echo (stream.ts + payload.ts) validates against these
    // re-declared constants because reasoning-key.ts is not strip-safe to import.
    // Unlike the vendored provenance triple pinned above, the runtime set is
    // deliberately narrower: it is the intersection of the fork parser's
    // observable reasoningFields ("reasoning_content"/"reasoning"/"reasoning_text",
    // openai-completions.ts:488) and this vendored dialect's valid keys.
    // "reasoning_details" is excluded — the fork parser never surfaces it, so
    // accepting it in KNOWN_REASONING_KEYS would be unobservable dead state.
    // "reasoning_text" is excluded too — it is a Pi-ism, not a Kimi wire
    // dialect key, so accepting it would risk echoing it back to Moonshot.
    assert.deepEqual([...RUNTIME_KNOWN_REASONING_KEYS], ["reasoning_content", "reasoning"]);
    assert.equal(RUNTIME_DEFAULT_REASONING_KEY, mod.DEFAULT_REASONING_KEY);
    assert.equal(RUNTIME_KNOWN_REASONING_KEYS[0], mod.KNOWN_REASONING_KEYS[0]);
    for (const key of RUNTIME_KNOWN_REASONING_KEYS) {
      assert.ok(
        mod.KNOWN_REASONING_KEYS.includes(key),
        `runtime key "${key}" must remain a subset of the vendored provenance triple`,
      );
    }
    // A re-vendor that changes the vendored default/head still fails this
    // test until the runtime copy in src/runtime-state.ts is reconciled.
  });

  it("echoes the default before any observation", () => {
    assert.equal(new mod.ReasoningKeyDialect().outboundKey(), "reasoning_content");
  });

  it("learns the observed inbound key and echoes it outbound", () => {
    const dialect = new mod.ReasoningKeyDialect();
    assert.equal(dialect.observe({ reasoning: "thinking…" }), "thinking…");
    assert.equal(dialect.outboundKey(), "reasoning");
  });

  it("resolves a priority-scan tie by KNOWN_REASONING_KEYS order", () => {
    const dialect = new mod.ReasoningKeyDialect();
    // Both keys present: the first known key wins (order is the contract).
    assert.equal(dialect.observe({ reasoning: "later", reasoning_content: "first" }), "first");
    assert.equal(dialect.outboundKey(), "reasoning_content");
  });

  it("stays pinned to an explicit key and ignores other keys", () => {
    const dialect = new mod.ReasoningKeyDialect("reasoning_details");
    // A non-matching key is not observed…
    assert.equal(dialect.observe({ reasoning: "z" }), undefined);
    // …and the outbound key never leaves the pin.
    assert.equal(dialect.outboundKey(), "reasoning_details");
    // The pinned key IS observed when present.
    assert.equal(dialect.observe({ reasoning_details: "d" }), "d");
    assert.equal(dialect.outboundKey(), "reasoning_details");
  });

  it("returns undefined for non-object sources (the guard)", () => {
    const dialect = new mod.ReasoningKeyDialect();
    assert.equal(dialect.observe(null), undefined);
    assert.equal(dialect.observe("reasoning_content"), undefined);
    assert.equal(dialect.observe(undefined), undefined);
    // outbound falls back to the default after fruitless observations.
    assert.equal(dialect.outboundKey(), "reasoning_content");
  });
});
