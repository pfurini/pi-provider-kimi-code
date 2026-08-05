// Read-only reuse of upstream Kimi Code CLI credentials.
//
// Users who already ran the upstream Kimi Code CLI and signed in have a valid
// OAuth token under `$KIMI_CODE_HOME/credentials/kimi-code.json` (defaults to
// `~/.kimi-code/...`). We also keep read-only support for legacy kimi-cli
// credentials under `$KIMI_SHARE_DIR/credentials/kimi-code.json` (defaults to
// `~/.kimi/...`). This module is isolated and strictly read-only (WS-D item
// 4, plan PR 3): no writes, no locks, no coordination with Pi's own
// CredentialStore. Its only intended consumer beyond tests is a future
// fork-side import command.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

export interface KimiCliCredentialsFile {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number; // Unix seconds (upstream convention)
  scope?: string;
  token_type?: string;
  expires_in?: number;
}

export function getKimiCodeCredentialPath(): string {
  const kimiCodeHome = process.env.KIMI_CODE_HOME || join(os.homedir(), ".kimi-code");
  return join(kimiCodeHome, "credentials", "kimi-code.json");
}

export function getKimiCredentialPaths(): string[] {
  const shareDir = process.env.KIMI_SHARE_DIR || join(os.homedir(), ".kimi");
  return [getKimiCodeCredentialPath(), join(shareDir, "credentials", "kimi-code.json")];
}

export function readKimiCliCredentials(): KimiCliCredentialsFile | null {
  for (const path of getKimiCredentialPaths()) {
    try {
      if (!existsSync(path)) continue;
      const data = JSON.parse(readFileSync(path, "utf-8")) as KimiCliCredentialsFile;
      if (!data.access_token || !data.refresh_token) continue;
      return data;
    } catch {
      continue;
    }
  }
  return null;
}
