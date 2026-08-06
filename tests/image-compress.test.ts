import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildImageCompressionCaption,
  compressImageForModel,
  formatByteSize,
  isAnimatedWebp,
} from "../src/image-compress.ts";
import { sniffImageDimensions, sniffImageMime } from "../src/image-policy.ts";

import { GARBAGE, makeImage, makeWebp } from "./image-fixtures.ts";

test("small in-budget image passes through untouched (fast path, no decode)", async () => {
  const png = await makeImage(32, 32, "image/png");
  const result = await compressImageForModel(png, "image/png");
  assert.equal(result.changed, false);
  assert.equal(result.data, png); // same reference: never decoded
});

test("oversized edge is downscaled to fit maxEdge and captioned data survives", async () => {
  const png = await makeImage(3000, 40, "image/png");
  const result = await compressImageForModel(png, "image/png", { maxEdge: 2000 });
  assert.equal(result.changed, true);
  assert.ok(Math.max(result.width, result.height) <= 2000);
  assert.equal(result.originalWidth, 3000);
  const dims = sniffImageDimensions(result.data);
  assert.ok(dims && Math.max(dims.width, dims.height) <= 2000);
});

test("maxEdge option is honored (a tighter edge shrinks further)", async () => {
  const png = await makeImage(1200, 1200, "image/png");
  const wide = await compressImageForModel(png, "image/png", { maxEdge: 800 });
  const tight = await compressImageForModel(png, "image/png", { maxEdge: 256 });
  assert.ok(Math.max(wide.width, wide.height) <= 800);
  assert.ok(Math.max(tight.width, tight.height) <= 256);
  assert.ok(Math.max(tight.width, tight.height) < Math.max(wide.width, wide.height));
});

test("byte budget forces the encode ladder and the result fits", async () => {
  const png = await makeImage(1500, 1500, "image/png");
  const budget = 20 * 1024;
  const result = await compressImageForModel(png, "image/png", {
    byteBudget: budget,
    maxEdge: 2000,
  });
  assert.equal(result.changed, true);
  assert.ok(result.finalByteLength <= budget);
});

test("GIF passes through (animation preserved; not recodable)", async () => {
  const gif = await makeImage(3000, 40, "image/gif");
  const result = await compressImageForModel(gif, "image/gif", { maxEdge: 100 });
  assert.equal(result.changed, false);
  assert.equal(result.data, gif);
});

test("animated WebP passes through even when it would otherwise be compressed", async () => {
  // Minimal RIFF/WEBP/VP8X header with the animation flag (bit 1 of byte 20).
  const anim = Buffer.alloc(24);
  anim.write("RIFF", 0, "latin1");
  anim.write("WEBP", 8, "latin1");
  anim.write("VP8X", 12, "latin1");
  anim[20] = 0x02;
  assert.ok(isAnimatedWebp(anim));
  const result = await compressImageForModel(anim, "image/webp", { byteBudget: 1 });
  assert.equal(result.changed, false);
  assert.equal(result.data, anim);
});

test("isAnimatedWebp is false for a static WebP", async () => {
  const webp = await makeWebp(16, 16);
  assert.equal(isAnimatedWebp(webp), false);
});

// The decoder memo is a process-wide module global shared by every factory, so
// a transient init failure must not disable WebP compression for the rest of
// the process. A fresh module instance keeps the other cases' already-warm memo
// out of this one.
function freshImageCompressModule(tag: string): Promise<typeof import("../src/image-compress.ts")> {
  return import(`../src/image-compress.ts?${tag}`);
}

test("a failed WebP decoder init is not memoized: the next call retries", async () => {
  const module = await freshImageCompressModule("webp-memo-retry");
  const webp = await makeWebp(1600, 1600);
  const wasm = globalThis.WebAssembly;
  const realCompile = wasm.compile;

  wasm.compile = () => Promise.reject(new Error("transient wasm compile failure"));
  try {
    const failed = await module.compressImageForModel(webp, "image/webp", { maxEdge: 512 });
    assert.equal(failed.changed, false, "decoder init failure degrades to passthrough");
  } finally {
    wasm.compile = realCompile;
  }

  const recovered = await module.compressImageForModel(webp, "image/webp", { maxEdge: 512 });
  assert.equal(recovered.changed, true, "decoder init is retried after a rejection");
  assert.ok(Math.max(recovered.width, recovered.height) <= 512);
});

test("WebP is decoded via injected wasm and re-encoded through the jimp ladder", async () => {
  const webp = await makeWebp(1600, 1600);
  const result = await compressImageForModel(webp, "image/webp", { maxEdge: 512 });
  assert.equal(result.changed, true);
  assert.ok(Math.max(result.width, result.height) <= 512);
  // Re-encoded to a jimp-supported format (PNG or JPEG), not WebP.
  assert.ok(
    sniffImageMime(result.data) === "image/png" || sniffImageMime(result.data) === "image/jpeg",
  );
});

test("decode failure returns the original bytes (best effort)", async () => {
  // Garbage labeled PNG, forced past the fast path with a tiny budget so it
  // reaches the decoder, which throws -> passthrough with the original bytes.
  const result = await compressImageForModel(GARBAGE, "image/png", { byteBudget: 1 });
  assert.equal(result.changed, false);
  assert.equal(result.data, GARBAGE);
});

test("empty and non-recodable inputs pass through", async () => {
  const empty = await compressImageForModel(new Uint8Array(0), "image/png");
  assert.equal(empty.changed, false);
  const svgish = await compressImageForModel(Buffer.from("<svg/>"), "image/svg+xml");
  assert.equal(svgish.changed, false);
});

test("cancellation via an already-aborted signal throws before decode", async () => {
  const png = await makeImage(3000, 40, "image/png");
  await assert.rejects(
    compressImageForModel(png, "image/png", { maxEdge: 500, signal: AbortSignal.abort() }),
    (err: Error) => err.name === "AbortError",
  );
});

test("caption and byte formatting render human-readable summaries", () => {
  const caption = buildImageCompressionCaption({
    original: { width: 3000, height: 2000, byteLength: 5_000_000, mimeType: "image/png" },
    final: { width: 2000, height: 1333, byteLength: 900_000, mimeType: "image/jpeg" },
  });
  assert.match(caption, /Image compressed to fit model limits/);
  assert.match(caption, /3000x2000/);
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(2048), "2 KB");
  assert.equal(formatByteSize(3_932_160), "3.8 MB");
});
