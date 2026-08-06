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
];
