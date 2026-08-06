// Device identification adapter over the vendored kimi-code identity module
// (companion follow-up, WS-K). Device-id mint/persist and the custom-header
// line dialect delegate to `src/vendor/kimi-code/oauth/identity.ts`, so vendor
// drift detection (npm run check:vendor, tests/vendor-drift.test.ts) protects
// live behavior. What stays adapter-side and why:
//   - the sw_vers-free macOS version read (WS-K keeps it here: the vendored
//     deviceModel() spawns sw_vers, we source the version from the plist);
//   - the D5 custom-header safety layer (token-name regex + ASCII sanitize)
//     over the vendored parse, which only splits `Name: Value` lines;
//   - identity-mode gating (native/minimal/kimi-code-compatible) and lazy
//     minting, so native/minimal never touch the device-id file.
// The User-Agent builders (createKimiUserAgent) live at their two production
// call sites (constants.ts KIMI_CODE_USER_AGENT, identity-modes.ts
// PI_PROVIDER_USER_AGENT); this file consumes the resulting constants, so it
// does not import the builder itself (an unused import would be flagged).

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";

import { KIMI_CODE_USER_AGENT, KIMI_UPSTREAM_VERSION, getKimiCodeHome } from "./constants.ts";
import {
  KIMI_CODE_PLATFORM,
  createKimiDeviceId,
  parseKimiCodeCustomHeaders as parseVendoredCustomHeaders,
} from "#oauth-identity";
import { type IdentityMode, type RequestClass, identityDescriptorFor } from "./identity-modes.ts";

export interface DeviceModelInput {
  /** os.type() output: "Darwin" | "Windows_NT" | "Linux" | "FreeBSD" | … */
  osType: string;
  release: string;
  /** os.arch() output: "x64" | "arm64" | … */
  arch: string;
  /** macOS productVersion (e.g. "15.2"), sourced from the plist. Used only on Darwin. */
  macVersion?: string;
}

function joinDeviceModelSegments(segments: Array<string | undefined>): string {
  return segments.filter((segment): segment is string => Boolean(segment)).join(" ");
}

// Pure function exposed for tests. Mirrors the vendored kimi-code deviceModel()
// (oauth/identity.ts): keys on os.type() output (Darwin / Windows_NT / else),
// takes os.arch()-style arch tokens (x64/arm64), and reports the full Windows
// kernel release. The one intentional divergence from the vendored path is the
// macOS version source — the vendored deviceModel() spawns `sw_vers`, while WS-K
// keeps this adapter sw_vers-free and feeds macVersion from the plist
// (parseMacProductVersion). Empty-segment handling (join of non-empty parts) is
// an adapter nicety: real os.* inputs are never empty, so the wire output is
// byte-identical to upstream for every live value.
export function computeDeviceModel(input: DeviceModelInput): string {
  const { osType, release, arch, macVersion } = input;
  if (osType === "Darwin") {
    return joinDeviceModelSegments(["macOS", macVersion || release, arch]);
  }
  if (osType === "Windows_NT") {
    return joinDeviceModelSegments(["Windows", release, arch]);
  }
  return joinDeviceModelSegments([osType, release, arch]);
}

// Where macOS keeps its product version. Upstream Kimi Code reads it through
// Python's platform.mac_ver(), which parses this same file, so it is the same
// source of truth as `sw_vers -productVersion` without the process spawn: a
// spawn costs ~10ms of blocked event loop, and pi pays it again on every
// /reload because it re-evaluates extension modules.
const MAC_PRODUCT_VERSION_PATH = "/System/Library/CoreServices/SystemVersion.plist";

// Exposed for tests. The plist is a flat XML property list, so the version sits
// in the <string> immediately after the ProductVersion key.
export function parseMacProductVersion(plist: string): string | undefined {
  const match = /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  return match?.[1].trim() || undefined;
}

let DEVICE_MODEL: string | undefined;

function setDeviceModel(macVersion: string | undefined): string {
  DEVICE_MODEL ??= computeDeviceModel({
    osType: os.type(),
    release: os.release(),
    arch: os.arch(),
    macVersion,
  });
  return DEVICE_MODEL;
}

async function loadMacDeviceModel(): Promise<void> {
  try {
    setDeviceModel(parseMacProductVersion(await readFile(MAC_PRODUCT_VERSION_PATH, "utf-8")));
  } catch {
    setDeviceModel(undefined);
  }
}

/**
 * Settles once the module-load lookup has produced a device model. Nothing in
 * the provider waits for it — headers stay synchronous — but tests use it to
 * exercise the async path without racing the fallback below.
 */
export const deviceModelReady: Promise<void> = (() => {
  if (os.type() !== "Darwin") {
    // Nothing to read: every other platform derives the model from os.release().
    setDeviceModel(undefined);
    return Promise.resolve();
  }
  // Read the version off the event loop at module load so the value is usually
  // in place before anything asks for a header.
  return loadMacDeviceModel();
})();

function getDeviceModel(): string {
  if (DEVICE_MODEL !== undefined) return DEVICE_MODEL;
  // A header was needed before the async read landed. Read the same file
  // synchronously rather than reporting the kernel release, which would put a
  // different device model on the wire than every later request. This costs
  // ~0.02ms against the ~10ms a `sw_vers` subprocess used to cost, and both
  // paths memoize into the same slot.
  try {
    return setDeviceModel(parseMacProductVersion(readFileSync(MAC_PRODUCT_VERSION_PATH, "utf-8")));
  } catch {
    return setDeviceModel(undefined);
  }
}

export function getOsVersion(): string {
  return os.release();
}

export function asciiHeaderValue(value: string, fallback = "unknown"): string {
  const trimmed = value.trim();
  /* oxlint-disable-next-line no-control-regex */
  if (/^[\x00-\x7F]*$/.test(trimmed)) {
    return trimmed;
  }
  /* oxlint-disable-next-line no-control-regex */
  const sanitized = trimmed.replace(/[^\x00-\x7F]/g, "").trim();
  return sanitized || fallback;
}

let DEVICE_ID: string | undefined;

// Device id mint/persist delegates to the vendored createKimiDeviceId
// (oauth/identity.ts), which read-or-mints under homeDir with randomUUID(),
// mkdirSync mode 0o700 and writeFileSync mode 0o600 — the exact D5 guarantees,
// now sourced from upstream so a regression there is caught by vendor drift.
// The home is resolved lazily (getKimiCodeHome) rather than a module-load-frozen
// path, and DEVICE_ID memoizes the result for the process.
function getStableDeviceId(): string {
  return (DEVICE_ID ??= createKimiDeviceId(getKimiCodeHome()));
}

// Custom headers (KIMI_CODE_CUSTOM_HEADERS). The vendored parse only splits
// `Name: Value` lines (trim, skip empty names); it does NOT validate header-name
// tokens or ASCII-sanitize values. The adapter delegates the line dialect to the
// vendored parse, then re-applies the D5 safety layer: the RFC token-name regex
// drops malformed names (e.g. "Bad Header") and asciiHeaderValue strips non-ASCII
// values, so `new Headers(...)` never throws. Intentional divergence from the
// vendored parse (see docs/upstream-interfaces.md).
export function parseKimiCodeCustomHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parseVendoredCustomHeaders(env))) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
    headers[name] = asciiHeaderValue(value);
  }
  return headers;
}

export function getCommonHeaders(): Record<string, string> {
  const headers = {
    "User-Agent": KIMI_CODE_USER_AGENT,
    "X-Msh-Platform": KIMI_CODE_PLATFORM,
    "X-Msh-Version": KIMI_UPSTREAM_VERSION,
    "X-Msh-Device-Name": os.hostname(),
    "X-Msh-Device-Model": getDeviceModel(),
    "X-Msh-Os-Version": getOsVersion(),
    "X-Msh-Device-Id": getStableDeviceId(),
  };
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, asciiHeaderValue(value)]),
  ) as Record<string, string>;
}

const RESERVED_PROVIDER_HEADERS = new Set([
  "accept",
  "anthropic-version",
  "authorization",
  "content-type",
  "user-agent",
  "x-api-key",
]);

function isReservedProviderHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return RESERVED_PROVIDER_HEADERS.has(normalized) || normalized.startsWith("x-msh-");
}

// Custom headers (KIMI_CODE_CUSTOM_HEADERS) reserved-filtered — applied at the
// lowest precedence in EVERY identity mode (D5), so they can never override
// auth, content-negotiation, or any X-Msh-* header.
function customProviderHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parseKimiCodeCustomHeaders(env)).filter(
      ([name]) => !isReservedProviderHeader(name),
    ),
  );
}

export function getKimiProviderHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return { ...customProviderHeaders(env), ...getCommonHeaders() };
}

// D5 identity resolver: the single place that decides which identity headers a
// request carries, driven by the src/identity-modes.ts truth table. Both the
// before_provider_headers hook and the stream overlay's mergeKimiRequestHeaders
// call it for the chat class; the five non-chat request classes each call it
// with their own class. Only kimi-code-compatible emits the X-Msh-* set and
// reads/creates ~/.kimi-code/device_id (via getCommonHeaders → getStableDeviceId);
// native/minimal never touch the device-id file. Custom headers apply in all
// modes at lowest precedence. X-Msh-Tool-Call-Id is NOT identity — the datasource
// tools add it on top of this resolver's output regardless of mode.
export function resolveKimiIdentityHeaders(
  mode: IdentityMode,
  requestClass: RequestClass,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const descriptor = identityDescriptorFor(mode, requestClass);
  if (descriptor.mshIdentity) {
    // kimi-code-compatible: full upstream identity (UA + six X-Msh-* + lazy
    // device id) over custom headers.
    return getKimiProviderHeaders(env);
  }
  const custom = customProviderHeaders(env);
  const identity: Record<string, string> = {};
  if (descriptor.userAgent !== null) {
    identity["User-Agent"] = asciiHeaderValue(descriptor.userAgent);
  }
  return { ...custom, ...identity };
}
