// Type-only mirror (OUR code) of the runtime surface this package consumes from
// the vendored kimi-code oauth identity module
// (src/vendor/kimi-code/oauth/identity.ts) at the manifest pin.
//
// Why a hand-written .d.ts instead of importing the vendored file directly:
// identity.ts carries `import type { DeviceHeaders } from './types'` — an
// extensionless relative import that Node's runtime type-strip loader drops
// (so the file loads fine at runtime, stripSafe: true) but that tsc rejects
// with TS2835 the moment the file enters the NodeNext main program (relative
// specifiers must carry an explicit extension under node16/nodenext). The
// vendored file is byte-verbatim (I9) and cannot be edited to add the
// extension, and TS2835 is a written-specifier error no `paths`/shim/@ts-*
// trick can suppress from an importing file. The kosong vendored files avoid
// this because they import via the `#/` alias (mapped to `.ts`), not `./types`.
//
// So `#oauth-identity` resolves to THIS declaration for tsc (via tsconfig
// `paths`) and to the real vendored identity.ts at runtime (via package.json
// `imports`): live behavior still delegates to the vendored code, only the
// types are mirrored here. A drift tripwire in tests/vendor-drift.test.ts
// imports the real identity.ts at runtime (where the type import is stripped)
// and asserts these symbols exist with the expected shape, so this mirror
// cannot silently desync from the pin. stripSafe: true means runtime-loadable;
// for the oauth pair it does NOT imply NodeNext-typecheckable.

export function createKimiUserAgent(options: {
  readonly productName: string;
  readonly version: string;
  readonly userAgentSuffix?: string | undefined;
}): string;

export function createKimiDeviceId(
  homeDir: string,
  options?: { readonly onFirstLaunch?: ((id: string) => void) | undefined },
): string;

export function readKimiDeviceId(homeDir: string): string | null;

export function parseKimiCodeCustomHeaders(env?: NodeJS.ProcessEnv): Record<string, string>;

export const KIMI_CODE_PLATFORM: string;
