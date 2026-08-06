import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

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
