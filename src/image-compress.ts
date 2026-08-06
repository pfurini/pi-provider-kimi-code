// Image compression for model ingestion. Ported and trimmed from kimi-code v2
// `agent/media/{image-compress,webp-decode}.ts` (pin 7c919f0376).
//
// A multimodal request carries each image as base64; an unbounded screenshot or
// photo wastes context tokens and can blow past the provider's per-image byte
// ceiling. This module downsamples and re-encodes such images to fit a pixel +
// byte budget, leaving already-small images untouched (the common case is a
// fast, codec-free pass-through).
//
// Design notes:
//  - jimp + the WebP wasm decoder are imported lazily inside the compress
//    function so the codecs are only paid for when an image actually needs
//    work; startup and the fast path stay cheap. These are the ONLY sanctioned
//    runtime deps (D7): no LLM SDK.
//  - Best effort: any decode/encode failure returns the original bytes
//    unchanged (`changed: false`). Callers verify the unchanged result still
//    satisfies their delivery limits before forwarding.
//  - PNG, JPEG, and non-animated WebP are re-encoded; WebP re-encodes through
//    the PNG/JPEG ladder after a wasm decode. GIF and animated WebP pass through
//    to preserve animation. Formats outside the recodable set pass through
//    (the format gate drops truly-unsupported formats upstream of this module).
//  - Compression is never silent: results carry the original dimensions so the
//    caller can render {@link buildImageCompressionCaption}.
//
// WebP decode differs from upstream: upstream compiles the decoder wasm from a
// base64 string committed to the repo because its single-file CLI bundle has no
// runtime node_modules. This package HAS node_modules, so the shipped
// `@jsquash/webp/codec/dec/webp_dec.wasm` is read from disk, compiled, and
// injected via the codec's `init()` hook (the default emscripten resolution
// `fetch()`es a `file://` URL, which Node's fetch does not implement).

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { normalizeImageMime, sniffImageDimensions } from "./image-policy.ts";

export const MAX_IMAGE_EDGE_PX = 2000;

export const IMAGE_BYTE_BUDGET = 3.75 * 1024 * 1024;

export const READ_IMAGE_BYTE_BUDGET = 256 * 1024;

export const MAX_IMAGE_DECODE_BYTES = 64 * 1024 * 1024;

const JPEG_QUALITY_STEPS = [80, 60, 40, 20] as const;

const FALLBACK_EDGES_PX = [2000, 1000, 768, 512, 384, 256] as const;

const PNG_RESCALE_FLOOR_PX = 1000;

const MAX_DECODE_PIXELS = 100_000_000;

const RECODABLE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);

export interface CompressImageOptions {
  readonly maxEdge?: number;
  readonly byteBudget?: number;
  readonly maxDecodeBytes?: number;
  // Aborts the CPU-bound decode/encode stage before it starts.
  readonly signal?: AbortSignal;
}

export interface CompressImageResult {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly changed: boolean;
  readonly originalByteLength: number;
  readonly finalByteLength: number;
}

export async function compressImageForModel(
  bytes: Uint8Array,
  mimeType: string,
  options: CompressImageOptions = {},
): Promise<CompressImageResult> {
  const maxEdge = options.maxEdge ?? MAX_IMAGE_EDGE_PX;
  const byteBudget = options.byteBudget ?? IMAGE_BYTE_BUDGET;
  const maxDecodeBytes = options.maxDecodeBytes ?? MAX_IMAGE_DECODE_BYTES;
  const normalizedMime = normalizeImageMime(mimeType);
  const dims = sniffImageDimensions(bytes);

  const passthrough = (): CompressImageResult => ({
    data: bytes,
    mimeType,
    width: dims?.width ?? 0,
    height: dims?.height ?? 0,
    originalWidth: dims?.width ?? 0,
    originalHeight: dims?.height ?? 0,
    changed: false,
    originalByteLength: bytes.length,
    finalByteLength: bytes.length,
  });

  if (bytes.length === 0) return passthrough();
  if (!RECODABLE_MIME.has(normalizedMime)) return passthrough();
  if (normalizedMime === "image/webp" && isAnimatedWebp(bytes)) return passthrough();

  const longestEdge = dims ? Math.max(dims.width, dims.height) : 0;
  const withinBytes = bytes.length <= byteBudget;
  const withinEdge = longestEdge > 0 && longestEdge <= maxEdge;
  if (withinBytes && (withinEdge || longestEdge === 0)) return passthrough();

  if (dims && dims.width * dims.height > MAX_DECODE_PIXELS) return passthrough();
  if (bytes.length > maxDecodeBytes) return passthrough();

  // The only place the abort is checked: gate the CPU-bound decode/encode. A
  // cancelled request throws here rather than spending seconds in jimp.
  options.signal?.throwIfAborted();

  try {
    const image = await decodeToJimp(bytes, normalizedMime);
    const preferLossless = normalizedMime !== "image/jpeg";
    const decodedWidth = image.width;
    const decodedHeight = image.height;

    fitWithinEdge(image, maxEdge);

    const encoded = await encodeWithinBudget(image, {
      preferLossless,
      byteBudget,
      fallbackEdges: FALLBACK_EDGES_PX,
    });

    const originalPixels = decodedWidth * decodedHeight;
    const finalPixels = encoded.width * encoded.height;
    const shrankBytes = encoded.data.length < bytes.length;
    const shrankPixels = finalPixels < originalPixels;
    if (!shrankBytes && !shrankPixels) return passthrough();

    return {
      data: encoded.data,
      mimeType: encoded.mimeType,
      width: encoded.width,
      height: encoded.height,
      originalWidth: decodedWidth,
      originalHeight: decodedHeight,
      changed: true,
      originalByteLength: bytes.length,
      finalByteLength: encoded.data.length,
    };
  } catch (error) {
    // Preserve an abort: cancellation must propagate, not degrade to a silent
    // best-effort passthrough.
    if (error instanceof Error && error.name === "AbortError") throw error;
    return passthrough();
  }
}

export interface CompressBase64Result {
  readonly base64: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly changed: boolean;
  readonly originalByteLength: number;
  readonly finalByteLength: number;
}

export async function compressBase64ForModel(
  base64: string,
  mimeType: string,
  options: CompressImageOptions = {},
): Promise<CompressBase64Result> {
  const maxDecodeBytes = options.maxDecodeBytes ?? MAX_IMAGE_DECODE_BYTES;
  const approxBytes = Math.floor((base64.length * 3) / 4);
  const unchanged = (bytes: number): CompressBase64Result => ({
    base64,
    mimeType,
    width: 0,
    height: 0,
    originalWidth: 0,
    originalHeight: 0,
    changed: false,
    originalByteLength: bytes,
    finalByteLength: bytes,
  });
  if (approxBytes > maxDecodeBytes) return unchanged(approxBytes);

  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64, "base64");
  } catch {
    return unchanged(0);
  }

  const result = await compressImageForModel(bytes, mimeType, options);
  if (!result.changed) {
    return {
      base64,
      mimeType,
      width: result.width,
      height: result.height,
      originalWidth: result.originalWidth,
      originalHeight: result.originalHeight,
      changed: false,
      originalByteLength: result.originalByteLength,
      finalByteLength: result.finalByteLength,
    };
  }
  return {
    base64: Buffer.from(result.data).toString("base64"),
    mimeType: result.mimeType,
    width: result.width,
    height: result.height,
    originalWidth: result.originalWidth,
    originalHeight: result.originalHeight,
    changed: true,
    originalByteLength: result.originalByteLength,
    finalByteLength: result.finalByteLength,
  };
}

export interface ImageVariantDescription {
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly mimeType: string;
}

export interface ImageCompressionCaptionInput {
  readonly original: ImageVariantDescription;
  readonly final: ImageVariantDescription;
}

// Rendered next to a compressed image so compression is never silent to the
// model. Ported from upstream `buildImageCompressionCaption` (original-path
// preservation is dropped: this overlay does not persist originals).
export function buildImageCompressionCaption(input: ImageCompressionCaptionInput): string {
  const sentences = [
    `Image compressed to fit model limits: original ${describeImageVariant(input.original)} -> ` +
      `sent ${describeImageVariant(input.final)}.`,
    "Fine detail may be lost.",
  ];
  return `<system>${sentences.join(" ")}</system>`;
}

function describeImageVariant(variant: ImageVariantDescription): string {
  const size = `${variant.mimeType} (${formatByteSize(variant.byteLength)})`;
  if (variant.width > 0 && variant.height > 0) {
    return `${String(variant.width)}x${String(variant.height)} ${size}`;
  }
  return size;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// =============================================================================
// jimp + WebP codec plumbing (lazy)
// =============================================================================

type JimpImage = Awaited<ReturnType<(typeof import("jimp"))["Jimp"]["fromBuffer"]>>;

interface EncodedImage {
  readonly data: Buffer;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
}

interface EncodeOptions {
  readonly preferLossless: boolean;
  readonly byteBudget: number;
  readonly fallbackEdges: readonly number[];
}

async function decodeToJimp(bytes: Uint8Array, normalizedMime: string): Promise<JimpImage> {
  const { Jimp } = await import("jimp");
  if (normalizedMime === "image/webp") {
    const decoded = await decodeWebp(bytes);
    return Jimp.fromBitmap({
      data: Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength),
      width: decoded.width,
      height: decoded.height,
    });
  }
  return Jimp.fromBuffer(Buffer.from(bytes));
}

async function encodeWithinBudget(image: JimpImage, opts: EncodeOptions): Promise<EncodedImage> {
  const { preferLossless, byteBudget, fallbackEdges } = opts;
  let smallest: EncodedImage | null = null;

  const consider = (data: Buffer, mimeType: string): EncodedImage => {
    const candidate: EncodedImage = { data, mimeType, width: image.width, height: image.height };
    if (smallest === null || candidate.data.length < smallest.data.length) {
      smallest = candidate;
    }
    return candidate;
  };

  const jpegLadder = async (): Promise<EncodedImage | null> => {
    for (const quality of JPEG_QUALITY_STEPS) {
      const jpeg = await image.getBuffer("image/jpeg", { quality });
      if (jpeg.length <= byteBudget) return consider(jpeg, "image/jpeg");
      consider(jpeg, "image/jpeg");
    }
    return null;
  };

  if (preferLossless) {
    const png = await image.getBuffer("image/png", { deflateLevel: 9 });
    if (png.length <= byteBudget) return consider(png, "image/png");
    consider(png, "image/png");

    for (const edge of fallbackEdges) {
      if (edge < PNG_RESCALE_FLOOR_PX) break;
      if (!fitWithinEdge(image, edge)) continue;
      const smallerPng = await image.getBuffer("image/png", { deflateLevel: 9 });
      if (smallerPng.length <= byteBudget) return consider(smallerPng, "image/png");
      consider(smallerPng, "image/png");
    }

    const atFloor = await jpegLadder();
    if (atFloor !== null) return atFloor;
    for (const edge of fallbackEdges) {
      if (edge >= PNG_RESCALE_FLOOR_PX) continue;
      if (!fitWithinEdge(image, edge)) continue;
      const atEdge = await jpegLadder();
      if (atEdge !== null) return atEdge;
    }
    return smallest!;
  }

  const atFitted = await jpegLadder();
  if (atFitted !== null) return atFitted;
  for (const edge of fallbackEdges) {
    if (!fitWithinEdge(image, edge)) continue;
    const atEdge = await jpegLadder();
    if (atEdge !== null) return atEdge;
  }
  return smallest!;
}

function fitWithinEdge(image: JimpImage, edge: number): boolean {
  const longest = Math.max(image.width, image.height);
  if (longest <= edge) return false;
  const factor = edge / longest;
  image.resize({
    w: Math.max(1, Math.round(image.width * factor)),
    h: Math.max(1, Math.round(image.height * factor)),
  });
  return true;
}

interface DecodedWebp {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

interface WasmModuleGlobal {
  readonly WebAssembly: { compile(bytes: Uint8Array): Promise<object> };
}

let webpDecoderReady: Promise<(bytes: Uint8Array) => Promise<DecodedWebp>> | null = null;

// Module-level memo of the compiled+initialized decoder. This is the one
// sanctioned module global here: it caches a codec instance, not request state.
// Only a SUCCESSFUL init stays memoized — a rejection clears the slot, because
// this global is shared by every factory in the process and a poisoned slot
// would silently downgrade every later WebP to passthrough until restart.
async function loadWebpDecoder(): Promise<(bytes: Uint8Array) => Promise<DecodedWebp>> {
  if (webpDecoderReady) return webpDecoderReady;
  const attempt = (async () => {
    const require = createRequire(import.meta.url);
    const wasmPath = require.resolve("@jsquash/webp/codec/dec/webp_dec.wasm");
    const [decodeModule, wasmBytes] = await Promise.all([
      import("@jsquash/webp/decode.js"),
      readFile(wasmPath),
    ]);
    const wasm = await (globalThis as unknown as WasmModuleGlobal).WebAssembly.compile(wasmBytes);
    await decodeModule.init(wasm as never);
    const decode = decodeModule.default;
    return async (bytes: Uint8Array) => {
      const copy = new Uint8Array(bytes);
      return (await decode(copy.buffer)) as unknown as DecodedWebp;
    };
  })();
  webpDecoderReady = attempt;
  // Identity-guarded so a late rejection cannot evict a newer successful memo.
  // Handled here rather than by the caller so concurrent waiters still share
  // the single in-flight attempt and all observe the same rejection.
  attempt.catch(() => {
    if (webpDecoderReady === attempt) webpDecoderReady = null;
  });
  return attempt;
}

async function decodeWebp(bytes: Uint8Array): Promise<DecodedWebp> {
  const decode = await loadWebpDecoder();
  return decode(bytes);
}

// Ported from upstream `isAnimatedWebp`: an animated WebP carries the VP8X
// chunk with the animation flag set. Animated images pass through uncompressed
// to preserve animation.
export function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 21) return false;
  return (
    hasAscii(bytes, "RIFF", 0) &&
    hasAscii(bytes, "WEBP", 8) &&
    hasAscii(bytes, "VP8X", 12) &&
    (bytes[20]! & 0x02) !== 0
  );
}

function hasAscii(bytes: Uint8Array, text: string, at: number): boolean {
  for (let i = 0; i < text.length; i++) {
    if (bytes[at + i] !== text.codePointAt(i)) return false;
  }
  return true;
}
