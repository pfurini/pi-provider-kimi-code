// Shared image fixtures for the C4 image-pipeline tests. Fixtures are minted at
// test time — PNG/JPEG/GIF via jimp, WebP via @jsquash/webp's encoder (the same
// injected-wasm mechanism the compressor uses to decode) — so no binary blobs
// live in git and the codec path is exercised end to end.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

export type RecodableMime = "image/png" | "image/jpeg" | "image/gif";

export async function makeImage(
  width: number,
  height: number,
  mime: RecodableMime,
): Promise<Uint8Array> {
  const { Jimp } = await import("jimp");
  const img = new Jimp({ width, height, color: 0xff0000ff });
  // High-entropy noise so PNG/JPEG do not collapse to a trivially tiny file —
  // the compression ladder must do real work on these fixtures.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const h = (x * 2654435761 + y * 40503 + x * y * 97) >>> 0;
      const color = (((h & 0xffffff) << 8) | 0xff) >>> 0;
      img.setPixelColor(color, x, y);
    }
  }
  const buf =
    mime === "image/jpeg"
      ? await img.getBuffer("image/jpeg", { quality: 90 })
      : mime === "image/png"
        ? await img.getBuffer("image/png", { deflateLevel: 6 })
        : await img.getBuffer("image/gif");
  return new Uint8Array(buf);
}

let webpEncoderReady: Promise<
  (img: { data: Uint8ClampedArray; width: number; height: number }) => Promise<ArrayBuffer>
> | null = null;

async function loadWebpEncoder(): Promise<
  (img: { data: Uint8ClampedArray; width: number; height: number }) => Promise<ArrayBuffer>
> {
  webpEncoderReady ??= (async () => {
    const require = createRequire(import.meta.url);
    const [encMod, wasmBytes] = await Promise.all([
      import("@jsquash/webp/encode.js"),
      readFile(require.resolve("@jsquash/webp/codec/enc/webp_enc.wasm")),
    ]);
    const wasm = await (
      globalThis as unknown as { WebAssembly: { compile(b: Uint8Array): Promise<object> } }
    ).WebAssembly.compile(wasmBytes);
    await encMod.init(wasm as never);
    return encMod.default as unknown as (img: {
      data: Uint8ClampedArray;
      width: number;
      height: number;
    }) => Promise<ArrayBuffer>;
  })();
  return webpEncoderReady;
}

export async function makeWebp(width: number, height: number): Promise<Uint8Array> {
  const encode = await loadWebpEncoder();
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = (i * 7) % 256;
    rgba[i * 4 + 1] = (i * 13) % 256;
    rgba[i * 4 + 2] = 0x40;
    rgba[i * 4 + 3] = 255;
  }
  const buf = await encode({ data: rgba, width, height });
  return new Uint8Array(buf);
}

export function toDataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

// Raw magic-byte prefixes for formats we never encode but must recognize.
export const BMP_HEADER = Buffer.from([0x42, 0x4d, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
export const TIFF_HEADER = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x00, 0x00]);
export const PDF_HEADER = Buffer.from("%PDF-1.7\n", "latin1");
export const GARBAGE = Buffer.from("not an image at all, just text bytes here", "latin1");
