// Pure A/B harness logic for the K3 failure corpus (WS-L, plan PR 6, R9).
// Everything here is offline-testable: no network I/O, no filesystem writes,
// no environment reads. `loadCorpus` only reads files under a directory the
// caller supplies. The live-execution branch (issuing real Kimi requests) is
// the sole impure part of the A/B mechanism and lives in the thin CLI wrapper
// `scripts/prompt-ab-runner.mjs`, never here (tsconfig excludes `scripts/`
// from typecheck, so pure logic that must be typechecked + unit-tested lives
// in this `src/` module instead).

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { type JsonRecord, isRecord } from "./payload.ts";

export interface CorpusConversationTurn {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface CorpusFailureSignature {
  kind: "regex";
  // JavaScript RegExp source (validated to compile at load time — PCRE-style
  // inline flags like "(?i)" are rejected by the constructor).
  pattern: string;
  // Optional JavaScript RegExp flags (e.g. "i"); validated with the pattern.
  flags?: string;
}

// Mirrors corpus/prompt-addenda/schema.json — kept in sync by hand (no
// runtime JSON-Schema validator dependency; loadCorpus does its own
// shape-check, mirroring the hand-rolled validators in src/config.ts).
export interface CorpusCase {
  id: string;
  description: string;
  model: string;
  targetAddendum: string | null;
  conversation: CorpusConversationTurn[];
  failureSignature: CorpusFailureSignature;
  example?: boolean;
  createdAt: string;
  source: string;
}

export interface LoadCorpusOptions {
  includeExamples?: boolean;
}

class CorpusCaseError extends Error {
  constructor(filePath: string, message: string) {
    super(`${filePath}: ${message}`);
    this.name = "CorpusCaseError";
  }
}

function requireString(value: unknown, filePath: string, field: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new CorpusCaseError(filePath, `expected a non-empty string at "${field}"`);
}

function requireConversation(value: unknown, filePath: string): CorpusConversationTurn[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CorpusCaseError(filePath, `expected a non-empty array at "conversation"`);
  }
  return value.map((turn, index) => {
    if (!isRecord(turn)) {
      throw new CorpusCaseError(filePath, `expected an object at "conversation/${index}"`);
    }
    const role = turn.role;
    if (role !== "user" && role !== "assistant" && role !== "system") {
      throw new CorpusCaseError(
        filePath,
        `expected "user" | "assistant" | "system" at "conversation/${index}/role"`,
      );
    }
    return {
      role,
      content: requireString(turn.content, filePath, `conversation/${index}/content`),
    };
  });
}

function requireFailureSignature(value: unknown, filePath: string): CorpusFailureSignature {
  if (!isRecord(value)) {
    throw new CorpusCaseError(filePath, `expected an object at "failureSignature"`);
  }
  if (value.kind !== "regex") {
    throw new CorpusCaseError(filePath, `expected "regex" at "failureSignature/kind"`);
  }
  const pattern = requireString(value.pattern, filePath, "failureSignature/pattern");
  const flags = value.flags;
  if (flags !== undefined && typeof flags !== "string") {
    throw new CorpusCaseError(filePath, `expected a string at "failureSignature/flags"`);
  }
  // The pattern must compile as a JavaScript RegExp: the runner and any future
  // signature evaluator are JS, so a PCRE-only pattern (e.g. an inline "(?i)")
  // committed to the corpus would otherwise crash the first consumer.
  try {
    new RegExp(pattern, flags);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CorpusCaseError(
      filePath,
      `"failureSignature" is not a valid JavaScript regex: ${detail}`,
    );
  }
  return flags === undefined ? { kind: "regex", pattern } : { kind: "regex", pattern, flags };
}

function validateCorpusCase(raw: unknown, filePath: string): CorpusCase {
  if (!isRecord(raw)) {
    throw new CorpusCaseError(filePath, "expected the case file to contain a JSON object");
  }
  const targetAddendum = raw.targetAddendum;
  if (targetAddendum !== null && typeof targetAddendum !== "string") {
    throw new CorpusCaseError(filePath, `expected a string or null at "targetAddendum"`);
  }
  return {
    id: requireString(raw.id, filePath, "id"),
    description: requireString(raw.description, filePath, "description"),
    model: requireString(raw.model, filePath, "model"),
    targetAddendum,
    conversation: requireConversation(raw.conversation, filePath),
    failureSignature: requireFailureSignature(raw.failureSignature, filePath),
    example: raw.example === true ? true : undefined,
    createdAt: requireString(raw.createdAt, filePath, "createdAt"),
    source: requireString(raw.source, filePath, "source"),
  };
}

// Reads + shape-validates every `*.json` case file in `dir` (schema.json is
// skipped — it is the schema, not a case). `example: true` cases (the
// committed corpus/prompt-addenda/example-k3-repro.json) are excluded unless
// `includeExamples` is set.
export function loadCorpus(dir: string, options: LoadCorpusOptions = {}): CorpusCase[] {
  const entries = readdirSync(dir).filter(
    (name) => name.endsWith(".json") && name !== "schema.json",
  );
  const cases: CorpusCase[] = [];
  for (const name of entries) {
    const filePath = join(dir, name);
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const parsed = validateCorpusCase(raw, filePath);
    if (parsed.example && !options.includeExamples) continue;
    cases.push(parsed);
  }
  return cases;
}

export type AddendumArm = "on" | "off";
export type TransportArm = "native" | "kimi-override";
export type TransportApi = "anthropic-messages" | "openai-completions";

export interface RunCell {
  case: CorpusCase;
  addendum: AddendumArm;
  transport: TransportArm;
  api: TransportApi;
}

const ADDENDUM_ARMS: readonly AddendumArm[] = ["on", "off"];
const TRANSPORT_ARMS: readonly TransportArm[] = ["native", "kimi-override"];

function apiForTransport(transport: TransportArm): TransportApi {
  return transport === "native" ? "anthropic-messages" : "openai-completions";
}

// Cartesian product: case x {addendum: on|off} x {transport: native|kimi-override}.
export function expandRunMatrix(cases: readonly CorpusCase[]): RunCell[] {
  const cells: RunCell[] = [];
  for (const corpusCase of cases) {
    for (const addendum of ADDENDUM_ARMS) {
      for (const transport of TRANSPORT_ARMS) {
        cells.push({ case: corpusCase, addendum, transport, api: apiForTransport(transport) });
      }
    }
  }
  return cells;
}

const USAGE_FIELD_NAMES = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
] as const;

type RawUsageFields = Partial<Record<(typeof USAGE_FIELD_NAMES)[number], number>>;

// Only a record carrying at least one recognized numeric field counts as
// "usage present" — an empty `usage: {}` at the top level must not mask a
// populated `choices[0].usage` (the kimi/openai quirk), which a bare
// isRecord() check would otherwise swallow.
function readUsageFields(value: unknown): RawUsageFields | undefined {
  if (!isRecord(value)) return undefined;
  const record = value as RawUsageFields;
  const hasRecognizedField = USAGE_FIELD_NAMES.some((field) => typeof record[field] === "number");
  return hasRecognizedField ? record : undefined;
}

function sumUsage(usage: RawUsageFields): number {
  if (typeof usage.total_tokens === "number") return usage.total_tokens;
  const input = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  const output = usage.output_tokens ?? usage.completion_tokens ?? 0;
  return input + output;
}

// Normalizes usage across both transport response shapes (R6, §4.4): the
// kimi/openai-completions transport may report usage at `choices[0].usage`;
// the Anthropic transport reports its own top-level `usage`. Checks the
// top-level shape first (present on both a plain OpenAI-style response and an
// Anthropic response), falling back to the nested kimi quirk whenever the
// top-level shape carries no recognized field (never lets an empty top-level
// `usage: {}` mask a populated nested one). Missing usage entirely returns 0
// (documented), never NaN.
export function perTurnTokenCost(response: unknown): number {
  if (!isRecord(response)) return 0;
  const topLevel = readUsageFields(response.usage);
  if (topLevel) return sumUsage(topLevel);

  const choices = response.choices;
  if (Array.isArray(choices) && isRecord(choices[0])) {
    const nested = readUsageFields((choices[0] as JsonRecord).usage);
    if (nested) return sumUsage(nested);
  }
  return 0;
}

export interface CompletedCell extends RunCell {
  // The raw provider response for this cell's turn (either transport's wire
  // shape) — perTurnTokenCost normalizes whichever shape it carries.
  response: unknown;
}

export interface AbReportRow {
  caseId: string;
  transport: TransportArm;
  onCost: number | undefined;
  offCost: number | undefined;
  // onCost - offCost; undefined when either arm is missing.
  delta: number | undefined;
}

export interface AbReport {
  rows: AbReportRow[];
}

// Groups completed cells by case + transport and computes the on/off per-turn
// token-cost delta. A case+transport pair missing one arm still reports a row
// (with that arm's cost undefined) rather than being silently dropped.
export function aggregateResults(cells: readonly CompletedCell[]): AbReport {
  const grouped = new Map<
    string,
    { caseId: string; transport: TransportArm; on?: number; off?: number }
  >();
  for (const cell of cells) {
    const key = `${cell.case.id} ${cell.transport}`;
    const entry = grouped.get(key) ?? { caseId: cell.case.id, transport: cell.transport };
    const cost = perTurnTokenCost(cell.response);
    if (cell.addendum === "on") entry.on = cost;
    else entry.off = cost;
    grouped.set(key, entry);
  }

  const rows: AbReportRow[] = [...grouped.values()].map((entry) => ({
    caseId: entry.caseId,
    transport: entry.transport,
    onCost: entry.on,
    offCost: entry.off,
    delta: entry.on !== undefined && entry.off !== undefined ? entry.on - entry.off : undefined,
  }));
  return { rows };
}

function formatCell(value: number | undefined): string {
  return value === undefined ? "-" : String(value);
}

// Deterministic (sorted by case id then transport) human-readable table.
export function formatAbReport(report: AbReport): string {
  if (report.rows.length === 0) return "No results.";
  const sorted = [...report.rows].sort(
    (a, b) => a.caseId.localeCompare(b.caseId) || a.transport.localeCompare(b.transport),
  );
  const header = "case | transport | off | on | delta";
  const lines = sorted.map(
    (row) =>
      `${row.caseId} | ${row.transport} | ${formatCell(row.offCost)} | ${formatCell(row.onCost)} | ${formatCell(row.delta)}`,
  );
  return [header, ...lines].join("\n");
}
