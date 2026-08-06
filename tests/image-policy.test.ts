import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildMalformedImageNotice,
  buildUnsupportedImageNotice,
  decodeBase64Prefix,
  isModelAcceptedImageMime,
  MODEL_ACCEPTED_IMAGE_MIMES,
  normalizeImageMime,
  parseImageDataUrl,
  sniffImageDimensions,
  sniffImageMime,
} from "../src/image-policy.ts";

import {
  BMP_HEADER,
  GARBAGE,
  makeImage,
  makeWebp,
  PDF_HEADER,
  TIFF_HEADER,
} from "./image-fixtures.ts";

test("normalizeImageMime: case, whitespace, jpg alias, parameters", () => {
  assert.equal(normalizeImageMime("IMAGE/PNG"), "image/png");
  assert.equal(normalizeImageMime("  image/jpeg  "), "image/jpeg");
  assert.equal(normalizeImageMime("image/jpg"), "image/jpeg");
  assert.equal(normalizeImageMime("image/webp; charset=binary"), "image/webp");
});

test("isModelAcceptedImageMime accepts exactly the closed set", () => {
  for (const mime of MODEL_ACCEPTED_IMAGE_MIMES) assert.ok(isModelAcceptedImageMime(mime));
  assert.ok(isModelAcceptedImageMime("image/jpg"));
  assert.ok(!isModelAcceptedImageMime("image/bmp"));
  assert.ok(!isModelAcceptedImageMime("image/avif"));
});

test("sniffImageMime returns the canonical MIME for accepted formats (real bytes)", async () => {
  const png = await makeImage(8, 8, "image/png");
  const jpeg = await makeImage(8, 8, "image/jpeg");
  const gif = await makeImage(8, 8, "image/gif");
  const webp = await makeWebp(8, 8);
  assert.equal(sniffImageMime(png), "image/png");
  assert.equal(sniffImageMime(jpeg), "image/jpeg");
  assert.equal(sniffImageMime(gif), "image/gif");
  assert.equal(sniffImageMime(webp), "image/webp");
});

test("sniffImageMime refuses unsupported and non-image bytes (I6: declared MIME insufficient)", () => {
  // BMP and TIFF are recognized images but not accepted -> null (refused).
  assert.equal(sniffImageMime(BMP_HEADER), null);
  assert.equal(sniffImageMime(TIFF_HEADER), null);
  // A non-image (PDF, plain text) can never be laundered by a declared image
  // MIME: the gate decides on the bytes, so both refuse.
  assert.equal(sniffImageMime(PDF_HEADER), null);
  assert.equal(sniffImageMime(GARBAGE), null);
});

test("sniffImageMime canonicalizes a mislabeled-but-valid image by its bytes", async () => {
  // A PNG whose declared MIME lies (image/webp) is still recognized as PNG.
  const png = await makeImage(8, 8, "image/png");
  assert.equal(sniffImageMime(png), "image/png");
});

test("decodeBase64Prefix sniffs from a short prefix", async () => {
  const png = await makeImage(64, 64, "image/png");
  const b64 = Buffer.from(png).toString("base64");
  const prefix = decodeBase64Prefix(b64);
  assert.ok(prefix.length <= 36);
  assert.equal(sniffImageMime(prefix), "image/png");
});

test("parseImageDataUrl parses valid data URLs and rejects others", () => {
  const parsed = parseImageDataUrl("data:image/png;base64,AAAA");
  assert.deepEqual(parsed, { mimeType: "image/png", base64: "AAAA" });
  assert.equal(parseImageDataUrl("https://example.com/a.png"), null);
  assert.equal(parseImageDataUrl("data:image/png,AAAA"), null); // not base64
});

test("sniffImageDimensions reads header dimensions", async () => {
  const png = await makeImage(123, 45, "image/png");
  assert.deepEqual(sniffImageDimensions(png), { width: 123, height: 45 });
  const gif = await makeImage(20, 30, "image/gif");
  assert.deepEqual(sniffImageDimensions(gif), { width: 20, height: 30 });
});

test("notices name the accepted formats and the offending input", () => {
  const unsupported = buildUnsupportedImageNotice("image/bmp");
  assert.match(unsupported, /image\/bmp/);
  assert.match(unsupported, /PNG, JPEG, GIF, and WebP/);
  const malformed = buildMalformedImageNotice("data:image/png;base64,@@@");
  assert.match(malformed, /not a valid data URL/);
});
