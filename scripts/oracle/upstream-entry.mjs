// Hermetic oracle — upstream capture entry (plan PR 5, WS-E I8).
//
// This module is an *esbuild bundle entry*, never run directly: its `#kimi/*`
// imports resolve to the pinned kimi-code checkout only under the bundle step
// documented in scripts/oracle/README.md. Bundling runs the REAL pinned
// kimi-code v2 OpenAI (kimi transport) provider against scripted, no-network
// responses and captures the exact chat-completions request body it would POST.
// A stubbed client short-circuits the network: the provider assembles the body,
// hands it to `chat.completions.create`, and we record it before any request
// leaves the process.
//
// Exported `buildUpstreamBodies()` is pure (no timestamps, no ordering
// nondeterminism beyond the provider's own), so scripts/oracle/check-clean.mjs
// can regenerate twice and require byte-identical output.

import { OpenAILegacyChatProvider } from "#kimi/kosong/provider/bases/openai/openai-legacy.ts";
import { kimiOpenAITrait } from "#kimi/kosong/provider/providers/kimi/kimi.contrib.ts";

import { CONVERSATIONS } from "./conversations.mjs";

const WIRE_MODEL_ID = "kimi-for-coding";
const BASE_URL = "https://api.kimi.com/coding/v1";

function makeStubClient(onCapture) {
  return {
    chat: {
      completions: {
        create(params) {
          onCapture(params);
          return {
            async withResponse() {
              async function* empty() {
                // no chunks: StreamedMessage completes immediately
              }
              return { data: empty(), response: { headers: new Headers() } };
            },
          };
        },
      },
    },
  };
}

async function captureBody(conversation) {
  let captured;
  const provider = new OpenAILegacyChatProvider({
    model: WIRE_MODEL_ID,
    baseUrl: BASE_URL,
    stream: true,
    maxTokens: conversation.maxTokens,
    // The kimi trait structurally satisfies OpenAIChatCompletionsHooks for the
    // serialization path (uploadVideo/endpoint extras are never reached here).
    hooks: kimiOpenAITrait,
    clientFactory: () =>
      makeStubClient((params) => {
        captured = params;
      }),
  });

  // Per-conversation thinking intent (optional). Passed as GenerateOptions so
  // the kimi trait's withThinking hook encodes the top-level `thinking` object;
  // absent for non-thinking conversations.
  const generateOptions = conversation.thinking ? { thinking: conversation.thinking } : undefined;
  await provider.generate(
    conversation.systemPrompt,
    conversation.tools,
    conversation.history,
    generateOptions,
  );
  if (captured === undefined) {
    throw new Error(`oracle: provider never issued a request for "${conversation.name}"`);
  }
  // Mirror the SDK's JSON serialization (drops `undefined`, preserves order).
  return JSON.parse(JSON.stringify(captured));
}

export async function buildUpstreamBodies() {
  const bodies = [];
  for (const conversation of CONVERSATIONS) {
    bodies.push({ name: conversation.name, body: await captureBody(conversation) });
  }
  return bodies;
}
