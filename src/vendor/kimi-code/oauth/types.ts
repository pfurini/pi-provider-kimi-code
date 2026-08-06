/**
 * Local shim (OUR code) for the `./types` surface the vendored oauth
 * `identity.ts` / `constants.ts` import (relative, type-only).
 */

export interface DeviceHeaders {
  [k: string]: string;
}

export interface OAuthFlowConfig {
  name: string;
  oauthHost: string;
  clientId: string;
}
