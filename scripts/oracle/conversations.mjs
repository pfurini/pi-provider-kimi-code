// Oracle corpus — kosong (upstream) representation.
//
// Each entry is fed to the *real* pinned kimi-code v2 OpenAI provider by
// scripts/oracle/upstream-entry.mjs to capture the reference wire body. The
// semantically-equivalent Pi `Context` for the same `name` is authored in
// tests/oracle-parity.test.ts; the parity test asserts our override-mode wire
// matches the captured fixture (modulo the documented nonmandatory allowlist).
// The two representations are authored by hand and MUST correspond — see
// scripts/oracle/README.md.
//
// Scope: kimi transport / override mode (openai-completions) ONLY. Native
// anthropic-messages is out of the oracle's scope by design (a diff there is a
// protocol difference, not a faithfulness bug).
//
// `maxTokens` is the shared generation cap; both sides emit
// `max_completion_tokens` from it, so it must equal the Pi override model's
// `maxTokens` (32768 for kimi-for-coding) for the mandatory field to match.

const READ_FILE_TOOL = {
  name: "read_file",
  description: "Read a file from disk.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Path to read" } },
    required: ["path"],
    additionalProperties: false,
  },
};

// A 1x1 transparent PNG. Small enough that BOTH sides keep it inline
// byte-identical: it is under the 1 MiB inline-upload threshold (no /files
// upload, keeps the capture hermetic) and under the 2000px / 3.75 MiB
// compression budget (our ladder passes it through unchanged), so the wire
// carries exactly this data URL. The identical literal is authored in
// tests/oracle-parity.test.ts (PI_IMAGE_PNG_1x1) — keep the two in sync.
const IMAGE_PNG_1x1_DATA_URL =
  "data:image/png;base64," +
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

export const CONVERSATIONS = [
  {
    name: "system-tools-user-text",
    systemPrompt: "You are a coding agent.",
    maxTokens: 32768,
    tools: [READ_FILE_TOOL],
    history: [
      {
        role: "user",
        content: [{ type: "text", text: "Read package.json." }],
        toolCalls: [],
      },
    ],
  },
  {
    name: "multi-turn-tool-result",
    systemPrompt: "You are a coding agent.",
    maxTokens: 32768,
    tools: [READ_FILE_TOOL],
    history: [
      {
        role: "user",
        content: [{ type: "text", text: "Show me package.json." }],
        toolCalls: [],
      },
      {
        role: "assistant",
        content: [],
        toolCalls: [
          {
            type: "function",
            id: "call_read_1",
            name: "read_file",
            arguments: JSON.stringify({ path: "package.json" }),
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_read_1",
        content: [{ type: "text", text: '{"name":"demo","version":"1.0.0"}' }],
        toolCalls: [],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Thanks." }],
        toolCalls: [],
      },
    ],
  },
  {
    // Thinking / reasoning-echo coverage (§4.4 thinking row). `thinking` drives
    // the provider's withThinking hook -> top-level `thinking` object.
    //
    // effort "on" (not a named effort like "high"): the oracle override model
    // carries NO `supportEfforts`, so our normalizeKimiPayload gates the
    // `thinking.effort` field off entirely (effortSupported is always false
    // here). A named effort would make upstream emit `thinking.effort` that our
    // serializer cannot match BY DESIGN, so this conversation deliberately
    // exercises `type:"enabled"` + `keep` + the reasoning_content back-fill, NOT
    // the effort-gating branch. Effort gating (effort emitted only when the
    // catalog advertises it) is unit-covered in tests/payload.test.ts.
    //
    // keep "all" mirrors DEFAULT_KIMI_CODE_CONFIG.model.thinkingKeep and is
    // load-bearing: it is what flips preserveThinking on upstream (and our
    // back-fill), so every replayed assistant turn carries `reasoning_content`
    // (empty here — no think parts), the field this conversation exists to pin.
    name: "thinking-reasoning-echo",
    systemPrompt: "You are a coding agent.",
    maxTokens: 32768,
    thinking: { effort: "on", keep: "all" },
    tools: [READ_FILE_TOOL],
    history: [
      {
        role: "user",
        content: [{ type: "text", text: "Show me package.json." }],
        toolCalls: [],
      },
      {
        role: "assistant",
        content: [],
        toolCalls: [
          {
            type: "function",
            id: "call_read_1",
            name: "read_file",
            arguments: JSON.stringify({ path: "package.json" }),
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_read_1",
        content: [{ type: "text", text: '{"name":"demo","version":"1.0.0"}' }],
        toolCalls: [],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Thanks." }],
        toolCalls: [],
      },
    ],
  },
  {
    // Inline-image coverage on the override path. A small data-URL image the
    // format gate accepts and the compression ladder passes through unchanged,
    // so both authorings carry the exact same `image_url` block on the wire.
    name: "image-inline-user",
    systemPrompt: "You are a coding agent.",
    maxTokens: 32768,
    tools: [],
    history: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image_url", imageUrl: { url: IMAGE_PNG_1x1_DATA_URL } },
        ],
        toolCalls: [],
      },
    ],
  },
];
