// Early ingestion layers (C4c): the input + context image gate/compression and
// their companion-handler scoping. The pure functions carry the logic; the
// handler tests prove non-Kimi sessions are untouched.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ContextEvent, ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";

import { registerKimiImageIngestion } from "../src/companion.ts";
import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import { PROVIDER_ID } from "../src/constants.ts";
import { sanitizeContextImages, sanitizeInputImages } from "../src/image-ingest.ts";
import { createToolSchemaCache } from "../src/tool-schema.ts";
import type { KimiRuntimeState } from "../src/runtime-state.ts";

import { makeImage } from "./image-fixtures.ts";

function img(mime: string, bytes: Uint8Array): ImageContent {
  return { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: mime };
}

function bmp(): ImageContent {
  const buf = Buffer.alloc(64);
  buf.write("BM", 0, "latin1");
  return img("image/png", buf); // declared png, sniffs bmp -> refused
}

function makeState(overrides: Partial<KimiRuntimeState> = {}): KimiRuntimeState {
  return {
    cwd: "/tmp/kimi-ingest",
    config: { ...DEFAULT_KIMI_CODE_CONFIG },
    resolvedModel: { ...DEFAULT_KIMI_CODE_CONFIG.model },
    modelExtras: {},
    projectTrusted: false,
    uploadCache: new Map(),
    schemaCache: createToolSchemaCache(),
    registersProvider: true,
    ...overrides,
  };
}

describe("sanitizeInputImages (input layer)", () => {
  it("refuses an unsupported image and emits a text notice", async () => {
    const { images, notes, changed } = await sanitizeInputImages([bmp()], 2000);
    assert.equal(changed, true);
    assert.equal(images.length, 0);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Image omitted/);
  });

  it("passes a supported in-budget image through unchanged", async () => {
    const png = img("image/png", await makeImage(16, 16, "image/png"));
    const { images, notes, changed } = await sanitizeInputImages([png], 2000);
    assert.equal(changed, false);
    assert.equal(images.length, 1);
    assert.equal(notes.length, 0);
  });

  it("compresses an oversized image and captions it (never silent)", async () => {
    const big = img("image/png", await makeImage(3000, 60, "image/png"));
    const { images, notes, changed } = await sanitizeInputImages([big], 2000);
    assert.equal(changed, true);
    assert.equal(images.length, 1);
    assert.ok(notes.some((n) => /compressed to fit model limits/.test(n)));
  });

  it("drops a consecutive duplicate image", async () => {
    const png = img("image/png", await makeImage(16, 16, "image/png"));
    const { images, changed } = await sanitizeInputImages([png, png], 2000);
    assert.equal(changed, true);
    assert.equal(images.length, 1);
  });
});

describe("sanitizeContextImages (context layer)", () => {
  it("replaces an unsupported image in a user message with a text part", async () => {
    const messages = [{ role: "user", content: [bmp()], timestamp: 0 }];
    const { messages: out, changed } = await sanitizeContextImages(messages, 2000);
    assert.equal(changed, true);
    const parts = out[0].content as unknown as Array<Record<string, unknown>>;
    assert.equal(parts[0].type, "text");
    assert.match(parts[0].text as string, /Image omitted/);
  });

  it("compresses an oversized image in a toolResult message and inserts a caption part", async () => {
    const big = img("image/png", await makeImage(3000, 60, "image/png"));
    const messages = [
      { role: "toolResult", toolCallId: "t1", toolName: "read", content: [big], timestamp: 0 },
    ];
    const { messages: out, changed } = await sanitizeContextImages(messages, 2000);
    assert.equal(changed, true);
    const parts = out[0].content as unknown as Array<Record<string, unknown>>;
    assert.ok(parts.some((p) => p.type === "text" && /compressed to fit/.test(p.text as string)));
    assert.ok(parts.some((p) => p.type === "image"));
  });

  it("leaves messages without an array content untouched (assistant, string content)", async () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 0 },
      { role: "user", content: "plain text", timestamp: 0 },
    ];
    const { messages: out, changed } = await sanitizeContextImages(messages, 2000);
    assert.equal(changed, false);
    // Untouched messages keep their original object reference (no rewrite).
    assert.strictEqual(out[0], messages[0]);
    assert.strictEqual(out[1], messages[1]);
  });

  it("returns changed=false when there are no images to sanitize", async () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }];
    const { changed } = await sanitizeContextImages(messages, 2000);
    assert.equal(changed, false);
  });

  it("drops a consecutive duplicate image within one content array", async () => {
    const png = img("image/png", await makeImage(16, 16, "image/png"));
    const messages = [{ role: "user", content: [png, png], timestamp: 0 }];
    const { messages: out, changed } = await sanitizeContextImages(messages, 2000);
    assert.equal(changed, true);
    const parts = out[0].content as unknown[];
    assert.equal(parts.length, 1);
  });
});

describe("registerKimiImageIngestion — session scoping", () => {
  function captureHandlers(state: KimiRuntimeState) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
    const pi = {
      on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
        handlers[name] = fn;
      },
    } as unknown as ExtensionAPI;
    registerKimiImageIngestion(pi, state);
    return handlers;
  }

  it("input handler is inert for a non-Kimi session", async () => {
    const handlers = captureHandlers(makeState());
    const event: InputEvent = {
      type: "input",
      text: "hi",
      images: [bmp()],
      source: "interactive",
    };
    const result = await handlers.input(event, { model: { provider: "openai" } });
    assert.equal(result, undefined);
  });

  it("input handler transforms a Kimi session's refused image", async () => {
    const handlers = captureHandlers(makeState());
    const event: InputEvent = {
      type: "input",
      text: "look",
      images: [bmp()],
      source: "interactive",
    };
    const result = (await handlers.input(event, { model: { provider: PROVIDER_ID } })) as {
      action: string;
      text: string;
      images: unknown[];
    };
    assert.equal(result.action, "transform");
    assert.equal(result.images.length, 0);
    assert.match(result.text, /Image omitted/);
  });

  it("context handler is inert for a non-Kimi session", async () => {
    const handlers = captureHandlers(makeState());
    const event: ContextEvent = {
      type: "context",
      messages: [{ role: "user", content: [bmp()], timestamp: 0 }] as ContextEvent["messages"],
    };
    const result = await handlers.context(event, { model: { provider: "anthropic" } });
    assert.equal(result, undefined);
  });
});
