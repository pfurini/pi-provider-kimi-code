// D5 identity truth table (plan PR 4). The single source of truth for the
// identity middleware (src/device.ts resolver, Commit 7) and the human-readable
// docs/identity-truth-table.md. Encodes, per (identity mode × request class),
// which User-Agent to send and whether to emit the full kimi-code X-Msh-*
// identity set (platform / version / device name / device model / os version /
// device id). Custom headers (KIMI_CODE_CUSTOM_HEADERS) apply in ALL modes at
// lowest precedence, reserved-filtered — a constant, so it is not encoded per
// cell.

import { KIMI_CODE_USER_AGENT, PROVIDER_VERSION } from "./constants.ts";
import { createKimiUserAgent } from "#oauth-identity";

export type IdentityMode = "native" | "minimal" | "kimi-code-compatible";

// Callers with no state.config.provider.identityHeaders in scope (module-level
// helpers invoked before an IdentityMode is threaded through) fall back to
// this — the pre-PR-4 wire behavior — rather than each repeating the literal.
export const DEFAULT_IDENTITY_MODE: IdentityMode = "kimi-code-compatible";

// The six package request classes. `chat` is the model request (native defers
// to the model/provider's own headers); the other five are the package's own
// authenticated HTTP calls to Moonshot.
export type RequestClass = "chat" | "catalog" | "uploads" | "usage" | "search" | "fetch";

export const IDENTITY_MODES: readonly IdentityMode[] = [
  "native",
  "minimal",
  "kimi-code-compatible",
];

export const REQUEST_CLASSES: readonly RequestClass[] = [
  "chat",
  "catalog",
  "uploads",
  "usage",
  "search",
  "fetch",
];

export interface IdentityDescriptor {
  // Resolved User-Agent string, or null to omit the header entirely (native
  // chat defers to the model/provider's own UA).
  userAgent: string | null;
  // Whether to emit the six X-Msh-* identity headers and touch/send the stable
  // device id. Only kimi-code-compatible does; native/minimal never do.
  mshIdentity: boolean;
}

// pi-provider-kimi-code/<PROVIDER_VERSION> — the Pi-specific UA that minimal and
// native (non-chat) send so the package's own service calls never go out with
// Node's default fetch UA (reconciliation §5.2). Built through the vendored
// createKimiUserAgent so the `<product>/<version>` format lives in one place,
// shared with KIMI_CODE_USER_AGENT (constants.ts). Yields
// "pi-provider-kimi-code/<PROVIDER_VERSION>".
export const PI_PROVIDER_USER_AGENT = createKimiUserAgent({
  productName: "pi-provider-kimi-code",
  version: PROVIDER_VERSION,
});

function descriptorFor(mode: IdentityMode, requestClass: RequestClass): IdentityDescriptor {
  if (mode === "kimi-code-compatible") {
    return { userAgent: KIMI_CODE_USER_AGENT, mshIdentity: true };
  }
  if (mode === "minimal") {
    return { userAgent: PI_PROVIDER_USER_AGENT, mshIdentity: false };
  }
  // native: chat defers to the model/provider; the five non-chat classes are
  // package HTTP calls to Moonshot with no native identity to inherit, so they
  // collapse to minimal (reconciliation §5.2).
  if (requestClass === "chat") {
    return { userAgent: null, mshIdentity: false };
  }
  return { userAgent: PI_PROVIDER_USER_AGENT, mshIdentity: false };
}

function buildTable(): Record<IdentityMode, Record<RequestClass, IdentityDescriptor>> {
  const table = {} as Record<IdentityMode, Record<RequestClass, IdentityDescriptor>>;
  for (const mode of IDENTITY_MODES) {
    const row = {} as Record<RequestClass, IdentityDescriptor>;
    for (const requestClass of REQUEST_CLASSES) {
      row[requestClass] = descriptorFor(mode, requestClass);
    }
    table[mode] = row;
  }
  return table;
}

export const IDENTITY_TABLE: Record<
  IdentityMode,
  Record<RequestClass, IdentityDescriptor>
> = buildTable();

export function identityDescriptorFor(
  mode: IdentityMode,
  requestClass: RequestClass,
): IdentityDescriptor {
  return IDENTITY_TABLE[mode][requestClass];
}
