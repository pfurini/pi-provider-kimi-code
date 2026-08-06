/**
 * Q2 option (b) (plan §6/§10, WS-B item 4): this package keeps the
 * catalog-driven `input` values including `"video"` (src/models.ts's guarded
 * cast) rather than stripping it. Pi's own model-list, message-transform,
 * tool-execution, and wire-serialization code all gate on
 * `model.input.includes("image")` — never on `"video"` — so carrying
 * `"video"` through is currently inert. This suite pins that: a model whose
 * `input` contains `"video"` must behave IDENTICALLY to an image-only twin
 * through every real Pi consumer of `model.input` this plan cites (§4.5/Q2):
 * `read.ts`, `transform-messages.ts`, `openai-completions.ts`,
 * `list-models.ts`. It is meant to fail loudly the day a future Pi version
 * starts branching on an unknown modality.
 *
 * `transformMessages` and openai-completions' `streamSimple` are reachable
 * through pi-ai's public `./api/*` subpath exports (computed specifiers, as
 * in src/stream.ts, so old pi-ai without these subpaths still type-checks).
 * `createReadToolDefinition` is a named export of `@earendil-works/pi-coding-agent`.
 * `listModels` is CLI-internal and not in the package's exports map, so it is
 * imported by file URL from the built dist, mirroring
 * tests/stream-overlay.test.ts's composer import.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import {
  createReadToolDefinition,
  ModelRuntime,
  type ReadOperations,
} from "@earendil-works/pi-coding-agent";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";

const transformMessagesModule = "@earendil-works/pi-ai/api/transform-messages";
const openAICompletionsModule = "@earendil-works/pi-ai/api/openai-completions";

type TransformMessagesFn = (messages: unknown[], model: Model<Api>) => unknown[];
type StreamSimpleFn = (
  model: Model<"openai-completions">,
  context: Context,
  options?: Record<string, unknown>,
) => AsyncIterable<unknown>;
type ListModelsFn = (
  modelRuntime: ModelRuntime,
  searchPattern?: string,
  signal?: AbortSignal,
) => Promise<void>;

let transformMessages: TransformMessagesFn;
let streamSimpleOpenAICompletions: StreamSimpleFn;
let listModels: ListModelsFn;

before(async () => {
  const tm = (await import(transformMessagesModule)) as { transformMessages: TransformMessagesFn };
  transformMessages = tm.transformMessages;
  const oc = (await import(openAICompletionsModule)) as { streamSimple: StreamSimpleFn };
  streamSimpleOpenAICompletions = oc.streamSimple;
  const listModelsUrl = new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/cli/list-models.js",
    import.meta.url,
  );
  const lm = (await import(listModelsUrl.href)) as { listModels: ListModelsFn };
  listModels = lm.listModels;
});

const nativeK3 = kimiCodingProvider()
  .getModels()
  .find((m) => m.id === "k3")!;

const imageOnly: Model<Api> = { ...nativeK3, input: ["text", "image"] };
const imageAndVideo: Model<Api> = {
  ...nativeK3,
  input: ["text", "image", "video"] as unknown as Model<Api>["input"],
};

describe("transformMessages (pi-ai) — model.input consumption", () => {
  it("an image+video model behaves identically to an image-only model", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "hi" },
          { type: "image", data: "AAA", mimeType: "image/png" },
        ],
      },
    ];
    const outImageOnly = transformMessages(structuredClone(messages), imageOnly);
    const outImageAndVideo = transformMessages(structuredClone(messages), imageAndVideo);
    assert.deepEqual(outImageOnly, outImageAndVideo);
  });
});

describe("read tool (pi-coding-agent) — model.input consumption", () => {
  // 1x1 transparent PNG. Content is irrelevant; only its presence matters —
  // ReadOperations is fully stubbed so no real filesystem is touched.
  const TINY_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  function stubOperations(): ReadOperations {
    return {
      access: async () => {},
      readFile: async () => Buffer.from(TINY_PNG_BASE64, "base64"),
      detectImageMimeType: async () => "image/png",
    };
  }

  it("produces identical output for an image-only and an image+video model", async () => {
    const tool = createReadToolDefinition("/", { operations: stubOperations() });
    const resultImageOnly = await tool.execute(
      "call-1",
      { path: "photo.png" },
      undefined,
      undefined,
      { model: imageOnly } as never,
    );
    const resultImageAndVideo = await tool.execute(
      "call-2",
      { path: "photo.png" },
      undefined,
      undefined,
      { model: imageAndVideo } as never,
    );
    assert.deepEqual(resultImageOnly, resultImageAndVideo);
  });
});

describe("openai-completions streamSimple (pi-ai) — model.input consumption", () => {
  const openAIImageOnly: Model<"openai-completions"> = {
    id: "k3",
    name: "Kimi K3",
    api: "openai-completions",
    provider: "kimi-coding",
    baseUrl: "https://api.kimi.com/coding/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 131072,
  };
  const openAIImageAndVideo: Model<"openai-completions"> = {
    ...openAIImageOnly,
    input: ["text", "image", "video"] as unknown as ("text" | "image")[],
  };

  const context: Context = {
    systemPrompt: "",
    messages: [
      { role: "user", content: [{ type: "text", text: "look at this" }] },
      {
        role: "assistant",
        api: "openai-completions",
        provider: "kimi-coding",
        model: "k3",
        content: [{ type: "tool_use", id: "tool-1", name: "capture", input: {} }],
        stopReason: "tool_use",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: Date.now(),
      },
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "capture",
        content: [{ type: "image", data: "AAA", mimeType: "image/png" }],
      },
    ],
  } as unknown as Context;

  async function capturePayload(
    model: Model<"openai-completions">,
  ): Promise<Record<string, unknown>> {
    let captured: Record<string, unknown> | undefined;
    const stream = streamSimpleOpenAICompletions(model, context, {
      apiKey: "test-key",
      onPayload: (payload: unknown) => {
        captured = payload as Record<string, unknown>;
        throw new Error("payload captured");
      },
    });
    for await (const _event of stream) {
      // Drain until onPayload's throw ends the stream with an error event.
    }
    assert.ok(captured, "expected onPayload to run before the request went out");
    return captured;
  }

  it("serializes tool-result image content identically for an image-only and image+video model", async () => {
    const payloadImageOnly = await capturePayload(openAIImageOnly);
    const payloadImageAndVideo = await capturePayload(openAIImageAndVideo);
    assert.deepEqual(payloadImageOnly.messages, payloadImageAndVideo.messages);
  });
});

describe("listModels (pi-coding-agent CLI) — model.input consumption", () => {
  async function listedRow(model: Model<Api>): Promise<string[]> {
    const originalApiKey = process.env.KIMI_API_KEY;
    process.env.KIMI_API_KEY = "test-key";
    const originalLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      const rt = await ModelRuntime.create({
        modelsPath: null,
        authPath: undefined,
        allowModelNetwork: false,
      });
      rt.registerProvider("kimi-coding", {
        api: "anthropic-messages",
        streamSimple: (() => (async function* () {})()) as never,
        models: [model],
      });
      await listModels(rt, "kimi-coding k3");
    } finally {
      console.log = originalLog;
      if (originalApiKey === undefined) delete process.env.KIMI_API_KEY;
      else process.env.KIMI_API_KEY = originalApiKey;
    }
    return lines.filter((line) => line.includes("k3"));
  }

  it("lists an image+video model's row identically to an image-only model's (same yes/no columns)", async () => {
    const rowImageOnly = await listedRow(imageOnly);
    const rowImageAndVideo = await listedRow(imageAndVideo);
    assert.ok(rowImageOnly.length > 0, "expected a listed row for the image-only model");
    assert.deepEqual(rowImageOnly, rowImageAndVideo);
  });
});
