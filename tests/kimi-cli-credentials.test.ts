/**
 * Plan PR 3 (WS-D item 4): isolated, read-only parsing of the upstream Kimi
 * Code CLI credential file (`$KIMI_CODE_HOME/credentials/kimi-code.json`,
 * falling back to legacy `$KIMI_SHARE_DIR/credentials/kimi-code.json`). No
 * writes, no locks — this module exists only so a future import command can
 * read what the upstream CLI already stored.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readKimiCliCredentials } from "../src/kimi-cli-credentials.ts";

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const originals: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) originals[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeCredentialsFile(dir: string, data: Record<string, unknown>): string {
  const credentialsDir = join(dir, "credentials");
  mkdirSync(credentialsDir, { recursive: true });
  const path = join(credentialsDir, "kimi-code.json");
  writeFileSync(path, JSON.stringify(data), "utf-8");
  return path;
}

describe("readKimiCliCredentials", () => {
  it("reads a valid credentials file under KIMI_CODE_HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "kimi-code-home-"));
    writeCredentialsFile(home, {
      access_token: "at-1",
      refresh_token: "rt-1",
      expires_at: 1234567890,
    });
    try {
      withEnv({ KIMI_CODE_HOME: home, KIMI_SHARE_DIR: undefined }, () => {
        const data = readKimiCliCredentials();
        assert.deepEqual(data, {
          access_token: "at-1",
          refresh_token: "rt-1",
          expires_at: 1234567890,
        });
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("prefers KIMI_CODE_HOME over KIMI_SHARE_DIR when both have valid credentials", () => {
    const codeHome = mkdtempSync(join(tmpdir(), "kimi-code-home-"));
    const shareDir = mkdtempSync(join(tmpdir(), "kimi-share-dir-"));
    writeCredentialsFile(codeHome, { access_token: "at-code-home", refresh_token: "rt-1" });
    writeCredentialsFile(shareDir, { access_token: "at-share-dir", refresh_token: "rt-2" });
    try {
      withEnv({ KIMI_CODE_HOME: codeHome, KIMI_SHARE_DIR: shareDir }, () => {
        const data = readKimiCliCredentials();
        assert.equal(data?.access_token, "at-code-home");
      });
    } finally {
      rmSync(codeHome, { recursive: true, force: true });
      rmSync(shareDir, { recursive: true, force: true });
    }
  });

  it("falls back to KIMI_SHARE_DIR when KIMI_CODE_HOME has no credentials", () => {
    const codeHome = mkdtempSync(join(tmpdir(), "kimi-code-home-empty-"));
    const shareDir = mkdtempSync(join(tmpdir(), "kimi-share-dir-"));
    writeCredentialsFile(shareDir, { access_token: "at-share-dir", refresh_token: "rt-2" });
    try {
      withEnv({ KIMI_CODE_HOME: codeHome, KIMI_SHARE_DIR: shareDir }, () => {
        const data = readKimiCliCredentials();
        assert.equal(data?.access_token, "at-share-dir");
      });
    } finally {
      rmSync(codeHome, { recursive: true, force: true });
      rmSync(shareDir, { recursive: true, force: true });
    }
  });

  it("returns null when neither path exists", () => {
    const codeHome = join(tmpdir(), `kimi-code-home-missing-${Date.now()}`);
    const shareDir = join(tmpdir(), `kimi-share-dir-missing-${Date.now()}`);
    withEnv({ KIMI_CODE_HOME: codeHome, KIMI_SHARE_DIR: shareDir }, () => {
      assert.equal(readKimiCliCredentials(), null);
    });
  });

  it("returns null when the file is missing required fields", () => {
    const codeHome = mkdtempSync(join(tmpdir(), "kimi-code-home-partial-"));
    writeCredentialsFile(codeHome, { access_token: "at-only" }); // no refresh_token
    try {
      withEnv({ KIMI_CODE_HOME: codeHome, KIMI_SHARE_DIR: undefined }, () => {
        assert.equal(readKimiCliCredentials(), null);
      });
    } finally {
      rmSync(codeHome, { recursive: true, force: true });
    }
  });
});
