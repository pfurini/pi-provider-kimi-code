// Wire-backstop layer of the image pipeline (C4b): the gate + compression that
// run inside applyKimiPayloadMutations, the overlay's fail-closed owner. This is
// the layer that makes an unsupported format "provably unable to reach the wire"
// on every path including compaction and a direct bare-Agent caller.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  applyKimiPayloadMutations,
  type KimiPayloadContext,
  type Uploader,
} from "../src/payload.ts";
import { sniffImageDimensions, sniffImageMime } from "../src/image-policy.ts";

import { makeImage, toDataUrl } from "./image-fixtures.ts";

function dimsOf(bytes: Uint8Array): [number, number] {
  const d = sniffImageDimensions(bytes);
  assert.ok(d, "expected readable dimensions");
  return [d.width, d.height];
}

const defaultModelConfig = {
  contextWindow: 128_000,
  maxTokens: 4096,
  input: ["text", "image"],
  reasoning: false,
  reasoningMap: {},
  thinkingKeep: "all",
  generation: {},
  supportsThinkingType: "no",
} as unknown as KimiPayloadContext["modelConfig"];

const baseCtx = (overrides: Partial<KimiPayloadContext> = {}): KimiPayloadContext => ({
  api: "openai-completions",
  cacheRetention: "short",
  modelConfig: defaultModelConfig,
  ...overrides,
});

// A buffer whose magic bytes say `image/bmp` (an unsupported raster format),
// padded so the base64 prefix carries enough bytes to sniff.
function bmpBytes(): Uint8Array {
  const buf = Buffer.alloc(64);
  buf.write("BM", 0, "latin1");
  return buf;
}

// `%PDF` — a non-image that no declared MIME may launder onto the wire.
function pdfBytes(): Uint8Array {
  return Buffer.concat([Buffer.from("%PDF-1.7\n", "latin1"), Buffer.alloc(48)]);
}

function openaiPayload(url: string): Record<string, unknown> {
  return {
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
  };
}

function anthropicPayload(mediaType: string, data: string): Record<string, unknown> {
  return {
    messages: [
      {
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: mediaType, data } }],
      },
    ],
  };
}

function firstContent(payload: Record<string, unknown>): Record<string, unknown> {
  const messages = payload.messages as Array<Record<string, unknown>>;
  const content = messages[0].content as Array<Record<string, unknown>>;
  return content[0];
}

describe("image gate — anthropic-messages (native default path)", () => {
  it("replaces an unsupported image (BMP labeled image/png) with a text notice, no uploader", async () => {
    const data = Buffer.from(bmpBytes()).toString("base64");
    const payload = anthropicPayload("image/png", data);
    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages" }));
    const block = firstContent(payload);
    assert.equal(block.type, "text");
    assert.match(block.text as string, /Image omitted/);
  });

  it("refuses a non-image (PDF) mislabeled image/png", async () => {
    const data = Buffer.from(pdfBytes()).toString("base64");
    const payload = anthropicPayload("image/png", data);
    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages" }));
    assert.equal(firstContent(payload).type, "text");
  });

  it("gates unsupported images nested in a tool_result block", async () => {
    const data = Buffer.from(bmpBytes()).toString("base64");
    const payload = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              content: [
                { type: "image", source: { type: "base64", media_type: "image/png", data } },
              ],
            },
          ],
        },
      ],
    };
    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages" }));
    const tr = (payload.messages[0].content as Array<Record<string, unknown>>)[0];
    const nested = (tr.content as Array<Record<string, unknown>>)[0];
    assert.equal(nested.type, "text");
  });

  it("forwards a supported image under its sniffed canonical media_type", async () => {
    const png = await makeImage(8, 8, "image/png");
    const data = Buffer.from(png).toString("base64");
    // Declared MIME lies (image/webp); the gate canonicalizes to image/png.
    const payload = anthropicPayload("image/webp", data);
    await applyKimiPayloadMutations(payload, baseCtx({ api: "anthropic-messages" }));
    const block = firstContent(payload);
    assert.equal(block.type, "image");
    assert.equal((block.source as Record<string, unknown>).media_type, "image/png");
  });
});

describe("image gate — openai-completions (override path)", () => {
  it("replaces an unsupported image with a text notice, no uploader", async () => {
    const url = toDataUrl("image/png", bmpBytes());
    const payload = openaiPayload(url);
    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));
    const block = firstContent(payload);
    assert.equal(block.type, "text");
    assert.match(block.text as string, /Image omitted/);
  });

  it("canonicalizes a mislabeled-but-valid image's data URL MIME", async () => {
    const png = await makeImage(8, 8, "image/png");
    const url = toDataUrl("image/webp", png);
    const payload = openaiPayload(url);
    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));
    const block = firstContent(payload);
    assert.equal(block.type, "image_url");
    assert.match((block.image_url as Record<string, string>).url, /^data:image\/png;base64,/);
  });

  it("leaves a remote (non-data) URL untouched", async () => {
    const payload = openaiPayload("https://example.com/a.png");
    await applyKimiPayloadMutations(payload, baseCtx({ api: "openai-completions" }));
    const block = firstContent(payload);
    assert.equal(block.type, "image_url");
    assert.equal((block.image_url as Record<string, string>).url, "https://example.com/a.png");
  });

  it("gate is idempotent (second application is a no-op)", async () => {
    const url = toDataUrl("image/png", bmpBytes());
    const payload = openaiPayload(url);
    await applyKimiPayloadMutations(payload, baseCtx());
    const once = JSON.stringify(payload);
    await applyKimiPayloadMutations(payload, baseCtx());
    assert.equal(JSON.stringify(payload), once);
  });
});

describe("image compression backstop (before upload)", () => {
  const captureUploader = (): {
    upload: Uploader;
    calls: Array<{ mime: string; data: string }>;
  } => {
    const calls: Array<{ mime: string; data: string }> = [];
    const upload: Uploader = async (mime, data) => {
      calls.push({ mime, data });
      return `ms://uploaded/${calls.length}`;
    };
    return { upload, calls };
  };

  it("compresses an oversized image before the uploader sees it", async () => {
    const png = await makeImage(3000, 60, "image/png");
    const { upload, calls } = captureUploader();
    const payload = openaiPayload(toDataUrl("image/png", png));
    await applyKimiPayloadMutations(
      payload,
      baseCtx({ upload, uploadCacheScope: "s", imageMaxEdgePx: 2000 }),
    );
    assert.equal(calls.length, 1);
    const sent = Buffer.from(calls[0].data, "base64");
    assert.ok(sent.length < png.length, "uploaded bytes are smaller than the original");
    const dims = sniffImageMime(sent);
    assert.ok(dims === "image/png" || dims === "image/jpeg");
    // The rewritten block points at the returned ms:// handle.
    assert.equal(
      (firstContent(payload).image_url as Record<string, string>).url,
      "ms://uploaded/1",
    );
  });

  it("a max_edge_px change busts the upload cache (key includes max_edge_px)", async () => {
    const png = await makeImage(2400, 2400, "image/png");
    const { upload, calls } = captureUploader();
    const cache = new Map<string, string>();
    await applyKimiPayloadMutations(
      openaiPayload(toDataUrl("image/png", png)),
      baseCtx({ upload, uploadCache: cache, uploadCacheScope: "s", imageMaxEdgePx: 2000 }),
    );
    await applyKimiPayloadMutations(
      openaiPayload(toDataUrl("image/png", png)),
      baseCtx({ upload, uploadCache: cache, uploadCacheScope: "s", imageMaxEdgePx: 512 }),
    );
    assert.equal(calls.length, 2, "different max_edge_px must miss the cache");
  });

  it("a repeat image with the same max_edge_px hits the cache (no second upload)", async () => {
    const png = await makeImage(2400, 2400, "image/png");
    const { upload, calls } = captureUploader();
    const cache = new Map<string, string>();
    for (let i = 0; i < 2; i++) {
      await applyKimiPayloadMutations(
        openaiPayload(toDataUrl("image/png", png)),
        baseCtx({ upload, uploadCache: cache, uploadCacheScope: "s", imageMaxEdgePx: 2000 }),
      );
    }
    assert.equal(calls.length, 1, "identical image + params reuse the cached ms:// handle");
  });

  // The uploader returns null when the (compressed) bytes fall below the inline
  // threshold. The compressed bytes must still reach the wire — never the
  // original — so "threshold applies after compression" holds.
  it("openai: below-threshold inline keeps the COMPRESSED bytes, not the original", async () => {
    const png = await makeImage(3000, 200, "image/png");
    const inlineUploader: Uploader = async () => null; // always inline
    const payload = openaiPayload(toDataUrl("image/png", png));
    await applyKimiPayloadMutations(
      payload,
      baseCtx({ upload: inlineUploader, uploadCacheScope: "s", imageMaxEdgePx: 512 }),
    );
    const url = (firstContent(payload).image_url as Record<string, string>).url;
    assert.match(url, /^data:image\/(png|jpeg);base64,/);
    const parsed = url.slice(url.indexOf(",") + 1);
    const sent = Buffer.from(parsed, "base64");
    assert.ok(sent.length < png.length, "inline bytes are the compressed ones");
    assert.ok(Math.max(...dimsOf(sent)) <= 512);
  });

  it("anthropic: below-threshold inline keeps the COMPRESSED bytes, not the original", async () => {
    const png = await makeImage(3000, 200, "image/png");
    const inlineUploader: Uploader = async () => null;
    const payload = anthropicPayload("image/png", Buffer.from(png).toString("base64"));
    await applyKimiPayloadMutations(
      payload,
      baseCtx({
        api: "anthropic-messages",
        upload: inlineUploader,
        uploadCacheScope: "s",
        imageMaxEdgePx: 512,
      }),
    );
    const source = firstContent(payload).source as Record<string, string>;
    assert.equal(source.type, "base64");
    assert.ok(["image/png", "image/jpeg"].includes(source.media_type));
    const sent = Buffer.from(source.data, "base64");
    assert.ok(sent.length < png.length, "inline bytes are the compressed ones");
    assert.ok(Math.max(...dimsOf(sent)) <= 512);
  });

  // A genuine upload failure (as opposed to the below-threshold null path) is a
  // throw: uploadKimiFile only reaches the network for above-threshold bytes, so
  // a failure means "doesn't fit and could not upload". The transform must
  // propagate it unmodified (plan §10: "surface the provider error … never a
  // partial payload"), leaving the block un-rewritten rather than sending an
  // oversized inline image.
  it("openai: a genuine upload failure propagates and never rewrites the block to inline", async () => {
    const png = await makeImage(3000, 200, "image/png");
    const url = toDataUrl("image/png", png);
    const failingUploader: Uploader = async () => {
      throw new Error("500 upstream files endpoint down");
    };
    const payload = openaiPayload(url);
    await assert.rejects(
      () =>
        applyKimiPayloadMutations(
          payload,
          baseCtx({ upload: failingUploader, uploadCacheScope: "s", imageMaxEdgePx: 2000 }),
        ),
      /files endpoint down/,
    );
    // The block is left exactly as received — no ms:// substitution, no inline
    // rewrite to compressed-but-oversized bytes.
    assert.deepEqual(firstContent(payload).image_url, { url });
  });

  it("anthropic: a genuine upload failure propagates and never rewrites the block to inline", async () => {
    const png = await makeImage(3000, 200, "image/png");
    const data = Buffer.from(png).toString("base64");
    const failingUploader: Uploader = async () => {
      throw new Error("500 upstream files endpoint down");
    };
    const payload = anthropicPayload("image/png", data);
    await assert.rejects(
      () =>
        applyKimiPayloadMutations(
          payload,
          baseCtx({
            api: "anthropic-messages",
            upload: failingUploader,
            uploadCacheScope: "s",
            imageMaxEdgePx: 2000,
          }),
        ),
      /files endpoint down/,
    );
    assert.deepEqual(firstContent(payload).source, {
      type: "base64",
      media_type: "image/png",
      data,
    });
  });
});
