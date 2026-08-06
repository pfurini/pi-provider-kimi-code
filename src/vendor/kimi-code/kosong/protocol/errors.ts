/**
 * Local shim (OUR code) for the `#/kosong/protocol/errors` surface the vendored
 * `kimi-schema.ts` imports. Only `ProtocolErrors.codes.PROVIDER_API_ERROR` is
 * referenced; the code string matches upstream `PROVIDER_API_ERROR_CODE`.
 */

export const ProtocolErrors = {
  codes: {
    PROVIDER_API_ERROR: "provider_api_error",
  },
} as const;
