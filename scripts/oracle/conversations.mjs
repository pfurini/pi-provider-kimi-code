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

// $-prefixed builtin tool (§4.4 line 268): upstream's convertKimiTool
// (kimi.contrib.ts:127-142) converts a `$`-named tool to a bare
// `{type:"builtin_function", function:{name}}`, dropping params entirely.
// Our side mirrors this in normalizeKimiTools/toKimiBuiltinIfPrefixed
// (payload.ts:489-502). `parameters` is populated here anyway so this
// conversation also proves the params are genuinely DROPPED, not just absent.
const BUILTIN_WEB_SEARCH_TOOL = {
  name: "$web_search",
  description: "Built-in web search.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "Search query" } },
    required: ["query"],
    additionalProperties: false,
  },
};

// A regular (non-$) tool used as the mid-conversation deferred-tools
// declaration below. Deliberately absent from the conversation's top-level
// `tools` — it is declared ONLY via the mid-conversation `messages[].tools`
// entry, mirroring upstream's deferred-tool semantics (a tool that is not
// immediately available is never duplicated into the top-level tools list).
const WEB_SEARCH_TOOL = {
  name: "web_search",
  description: "Search the web for information.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "Search query" } },
    required: ["query"],
    additionalProperties: false,
  },
};

// >64-char tool-call id (§4.4 line 266, kimi.ts:88-91: sanitizeToolCallId(id,
// 64), maxLength 64). A single occurrence (assistant tool_calls[].id + the
// matching tool result's tool_call_id) — deliberately not two, so neither side
// exercises the truncation-collision uniqueness suffix; both sides reuse the
// SAME vendored sanitizeToolCallId (src/vendor/kimi-code/kosong/provider/bases/
// tool-call-id.ts on our side; the upstream original on kosong's), so a single
// id's truncation is a pure, deterministic function of the input string —
// exactly what makes this row capturable byte-for-byte instead of merely
// unit-tested (tests/tool-call-id.test.ts already covers the general
// truncation/uniqueness mechanics off-wire).
const OVERSIZED_TOOL_CALL_ID = `call_read_${"a".repeat(60)}`; // 70 chars, > 64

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
  {
    // $-prefixed builtin tool coverage (§4.4 line 268). Mixes a normal tool
    // with a $-builtin in the SAME top-level `tools` array to prove the
    // conversion is selective, not blanket: `read_file` still gets full
    // schema normalization while `$web_search` collapses to a bare
    // builtin_function declaration with no params.
    name: "builtin-dollar-tool",
    systemPrompt: "You are a coding agent.",
    maxTokens: 32768,
    tools: [READ_FILE_TOOL, BUILTIN_WEB_SEARCH_TOOL],
    history: [
      {
        role: "user",
        content: [{ type: "text", text: "Search for the latest Kimi release notes." }],
        toolCalls: [],
      },
    ],
  },
  {
    // Mid-conversation deferred tools (§4.4 line 269, kimi.contrib.ts:256-258):
    // a tool declared mid-conversation via `messages[].tools`, not the
    // top-level `tools` array. Modeled as a synthetic `system` role message
    // carrying only `tools` (no content), positioned right after the tool
    // result that unlocked it — the exact shape our own overlay synthesizes
    // for a Pi `ToolResultMessage.addedToolNames` entry
    // (openai-completions.ts ~1291-1301: `{role:"system", tools:[...]}`,
    // filtered out of the top-level `tools` param). `web_search` is
    // deliberately absent from this conversation's top-level `tools` — it is
    // declared ONLY here, mirroring the deferred-load semantics.
    name: "deferred-tools-message",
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
        role: "system",
        content: [],
        toolCalls: [],
        tools: [WEB_SEARCH_TOOL],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Now search the web for the latest version." }],
        toolCalls: [],
      },
    ],
  },
  {
    // Oversized (>64 char) tool-call id coverage (§4.4 line 266). A single
    // occurrence — see OVERSIZED_TOOL_CALL_ID's comment for why this avoids
    // the truncation-collision uniqueness suffix and stays a pure function of
    // the input, making the two independently-authored sides byte-comparable.
    name: "oversized-tool-call-id",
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
            id: OVERSIZED_TOOL_CALL_ID,
            name: "read_file",
            arguments: JSON.stringify({ path: "package.json" }),
          },
        ],
      },
      {
        role: "tool",
        toolCallId: OVERSIZED_TOOL_CALL_ID,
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
