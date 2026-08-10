// Payload pipeline: shared types, pure utilities, file-upload IO edge,
// per-protocol message transforms, OpenAI tool-call / tool-schema normalizers,
// and the top-level applyKimiPayloadMutations that orchestrates them.

import { createHash } from "node:crypto";

import type { CacheRetention, ThinkingLevel } from "@earendil-works/pi-ai";
import type { KimiResolvedModelConfig, ModelReasoningEntry } from "./config.ts";

import { getBaseUrl } from "./constants.ts";
import { resolveKimiIdentityHeaders } from "./device.ts";
import { DEFAULT_IDENTITY_MODE, type IdentityMode } from "./identity-modes.ts";
import { compressBase64ForModel, MAX_IMAGE_EDGE_PX } from "./image-compress.ts";
import {
  buildMalformedImageNotice,
  buildUnsupportedImageNotice,
  decodeBase64Prefix,
  isDataUrl,
  parseImageDataUrl,
  sniffImageMime,
} from "./image-policy.ts";
import { type ToolSchemaCache, optimizeToolSchemas } from "./tool-schema.ts";
import { normalizeKimiToolCallIds } from "./tool-call-id.ts";
import { DEFAULT_REASONING_KEY } from "./runtime-state.ts";

// =============================================================================
// Shared types + small utilities
// =============================================================================

const DEFAULT_KIMI_INLINE_UPLOAD_THRESHOLD_BYTES = 1 * 1024 * 1024;

export type JsonRecord = Record<string, unknown>;
export type Uploader = (mimeType: string, data: string) => Promise<string | null>;

export function resolveCacheRetention(value?: CacheRetention): CacheRetention {
  if (value === "none" || value === "short" || value === "long") return value;
  const envRetention = process.env.PI_CACHE_RETENTION;
  if (envRetention === "none" || envRetention === "short" || envRetention === "long") {
    return envRetention;
  }
  return "short";
}

// Context for normalizeKimiPayload — every Kimi wire transform EXCEPT file
// upload. This is the pure, idempotent unit the before_provider_request hook
// delegates to (WS-E hook split). It reads no image blocks, so it commutes with
// the upload step below.
export interface NormalizeKimiPayloadContext {
  api: "anthropic-messages" | "openai-completions";
  // Factory-owned tool-schema memo (WS-F). Omitted → a fresh per-call cache.
  schemaCache?: ToolSchemaCache;
  cacheKey?: string;
  cacheRetention: CacheRetention;
  reasoning?: ThinkingLevel;
  // Outbound reasoning/thinking wire key echoed back to preserved-thinking Kimi
  // endpoints (R2). Per-factory, threaded from KimiRuntimeState.reasoningKey.
  // Omitted → "reasoning_content" (the vendored DEFAULT_REASONING_KEY at pin
  // 7c919f0376; src/vendor/kimi-code/kosong/provider/bases/openai/reasoning-key.ts).
  // True inbound observation (flipping this to "reasoning") is deferred to the
  // §8 `post` response-stream middleware; today it is always the default.
  reasoningKey?: string;
  modelConfig: KimiResolvedModelConfig;
}

export interface KimiPayloadContext extends NormalizeKimiPayloadContext {
  upload?: Uploader;
  uploadCacheScope?: string;
  // Factory-owned upload cache (WS-F): the content-addressed ms:// map, passed
  // in by the caller rather than held in a module global, so two factories
  // never share upload results. Omitted → a fresh request-scoped Map (no
  // cross-request memoization).
  uploadCache?: Map<string, string>;
  // Longest-edge ceiling (px) for the compression ladder, threaded from
  // config.image.max_edge_px. Omitted → MAX_IMAGE_EDGE_PX default. Folded into
  // the upload cache key so a config change busts stale ms:// handles.
  imageMaxEdgePx?: number;
  // Aborts the CPU-bound image decode/encode stage. Threaded from the caller's
  // stream options.
  signal?: AbortSignal;
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveReasoningForLevel(
  level: string,
  config: KimiResolvedModelConfig,
): ModelReasoningEntry | undefined {
  return config.reasoningMap[level];
}

// For a "only" (always-thinking) model the off→low coercion below keeps the
// wire in the thinking shape in the healthy case. The one degraded window —
// catalog unavailable, so buildKimiRequestModelConfig (src/stream.ts) leaves
// supportsThinkingType undefined, and the user manually selects "off" on
// kimi-for-coding-highspeed — was verified SAFE on 2026-08-10: a live probe to
// the override endpoint (POST /coding/v1/chat/completions, model
// kimi-for-coding-highspeed) with thinking:{type:"disabled"} returned HTTP 200
// and a normal non-thinking completion (no reasoning_content). The server
// tolerates disabling thinking on a thinking-only model — it simply honors it —
// so "off" is a harmless no-op there, not a wire error. Scope: only the
// override (openai-completions /chat/completions) path — the mode this package's
// users run — was probed; the native anthropic /messages branch that also emits
// thinking:{type:"disabled"} (see the adaptive-disable at ~payload.ts:779) hits
// the same backend and is expected to behave identically but was not probed. No
// guard is needed; if Kimi ever starts rejecting it, coerce
// supportsThinkingType:"only" in the degraded branch of
// buildKimiRequestModelConfig so this off→low coercion applies.
function resolveThinkingLevel(ctx: KimiPayloadContext): ThinkingLevel | undefined {
  if (ctx.modelConfig.supportsThinkingType === "no") return undefined;
  if (ctx.modelConfig.supportsThinkingType === "only") {
    if (!ctx.reasoning) return "low";
    const mapped = resolveReasoningForLevel(ctx.reasoning, ctx.modelConfig);
    if (mapped && !mapped.enabled) return "low";
  }
  return ctx.reasoning;
}

function parseInlineUploadThreshold(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_KIMI_INLINE_UPLOAD_THRESHOLD_BYTES;
}

function deriveFilesBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = url.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
  return match ? { mimeType: match[1], data: match[2] } : null;
}

function getUploadFilename(mimeType: string): string {
  const map: Record<string, string> = {
    "image/jpeg": "upload.jpg",
    "image/png": "upload.png",
    "image/gif": "upload.gif",
    "image/webp": "upload.webp",
    // Video extensions mirror upstream kimi-code's MIME_TO_EXT
    // (packages/kosong/src/providers/kimi-files.ts).
    "video/mp4": "upload.mp4",
    "video/mpeg": "upload.mpeg",
    "video/quicktime": "upload.mov",
    "video/webm": "upload.webm",
    "video/x-matroska": "upload.mkv",
    "video/x-msvideo": "upload.avi",
    "video/x-flv": "upload.flv",
    "video/3gpp": "upload.3gp",
  };
  return map[mimeType] ?? "upload.bin";
}

// =============================================================================
// File upload (I/O edge)
// =============================================================================

export interface UploadKimiFileDeps {
  fetch?: typeof fetch;
  // No package-internal default: this module has no registry of its own to
  // force a refresh through. The stream overlay (src/stream.ts) always binds
  // this to forceRefreshKimiAuth(streamConfig.modelRegistry, ...); omitting
  // it here degrades to "no refresh available" rather than reaching for a
  // global.
  refreshAccessToken?: (currentToken: string) => Promise<string | null>;
  signal?: AbortSignal;
  // D5 uploads-class identity mode. Omitted → kimi-code-compatible.
  identityHeaders?: IdentityMode;
}

async function noRefreshAvailable(): Promise<string | null> {
  return null;
}

export async function uploadKimiFile(
  apiKey: string,
  mimeType: string,
  data: string,
  thresholdBytes?: number,
  deps?: UploadKimiFileDeps,
): Promise<string | null> {
  // An already-aborted (or mid-flight-aborted) upload must never reach the
  // network, and must propagate out of this function rather than being
  // swallowed by the catch-all below: the caller (applyKimiPayloadMutations,
  // then streamSimpleKimi's onPayload) needs the rejection to stop the chat
  // request from going out with an un-uploaded payload (plan §10 abort case).
  deps?.signal?.throwIfAborted();
  const fetchImpl = deps?.fetch ?? fetch;
  const refreshAccessToken = deps?.refreshAccessToken ?? noRefreshAvailable;
  const buffer = Buffer.from(data, "base64");
  const isVideo = mimeType.startsWith("video/");
  if (!mimeType.startsWith("image/") && !isVideo) return null;
  const threshold =
    thresholdBytes ?? parseInlineUploadThreshold(process.env.KIMI_CODE_UPLOAD_THRESHOLD_BYTES);
  // The inline threshold applies to images only: the Kimi API has no inline
  // video path (upstream kimi-code uploads every video via /files), so videos
  // always upload.
  if (!isVideo && buffer.length <= threshold) return null;

  const filename = getUploadFilename(mimeType);
  const formData = new FormData();
  formData.append("file", new Blob([buffer], { type: mimeType }), filename);
  formData.append("purpose", isVideo ? "video" : "image");

  const uploadUrl = `${deriveFilesBaseUrl(getBaseUrl())}/files`;
  const debug = process.env.KIMI_CODE_DEBUG === "1";
  if (debug) {
    console.log(
      `\n[kimi-coding] Uploading ${filename} to ${uploadUrl} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`,
    );
  }

  const uploadIdentity = resolveKimiIdentityHeaders(
    deps?.identityHeaders ?? DEFAULT_IDENTITY_MODE,
    "uploads",
  );
  const postUpload = (token: string) =>
    fetchImpl(uploadUrl, {
      method: "POST",
      headers: { ...uploadIdentity, Authorization: `Bearer ${token}` },
      body: formData,
      ...(deps?.signal ? { signal: deps.signal } : {}),
    });

  try {
    let response = await postUpload(apiKey);
    // Kimi access tokens are short-lived and invalidated server-side as soon
    // as any peer process rotates them, so a 401 here usually means our key
    // snapshot went stale mid-session, not that login is broken. Mirror the
    // chat-stream recovery: force one refresh and retry once.
    let responseText: string | undefined;
    if (response.status === 401) {
      responseText = await response.text();
      const refreshed = await refreshAccessToken(apiKey);
      if (refreshed && refreshed !== apiKey) {
        console.error("[kimi-coding] upload got 401, retrying with refreshed token");
        response = await postUpload(refreshed);
        responseText = undefined;
      }
    }
    if (!response.ok)
      throw new Error(`${response.status} ${responseText ?? (await response.text())}`);
    const fileObj = (await response.json()) as { id?: string };
    if (!fileObj.id) throw new Error("missing file id");
    const fileUrl = `ms://${fileObj.id}`;
    if (debug) console.log(`[kimi-coding] Upload success: ${fileUrl}`);
    return fileUrl;
  } catch (err) {
    // Genuine upload failure of an above-threshold payload: surface the provider
    // error unmodified (plan §10). null is reserved for the below-threshold /
    // non-media short-circuits above, which never reach the network — so the
    // caller can tell "fits inline" (null) from "doesn't fit and could not
    // upload" (throw) and never sends a partial/oversized wire payload. This
    // also propagates a mid-flight abort (throwIfAborted above only guards the
    // already-aborted case), matching this function's header contract.
    console.error("[kimi-coding] Upload failed:", err);
    throw err;
  }
}

// =============================================================================
// Payload file transformers
//
// These walk the provider-specific payload shape and replace inline base64
// image blocks with ms:// references returned by the injected uploader. They
// take an Uploader rather than an apiKey so they can be unit-tested with a
// fake uploader; all network I/O stays behind that boundary.
//
// Successful uploads are remembered in the caller-supplied cache (WS-F:
// ctx.uploadCache, owned by the factory's KimiRuntimeState) so a conversation's
// images do not re-upload on every turn — payloads are rebuilt from session
// context each request. Keys are content hashes rather than the data URLs
// themselves so the cache does not retain every image's base64 payload in
// memory. The uploader's three outcomes drive the transform: an ms:// URL is
// substituted for the inline block; null means the (compressed) bytes fit inline
// and are kept as-is (never cached); a throw is a genuine upload failure that
// propagates out unmodified so the request fails rather than sending a partial
// or oversized payload (plan §10).
// =============================================================================

const MAX_UPLOADED_FILE_CACHE_ENTRIES = 512;

// Keyed on the PRE-compression bytes plus max_edge_px so a cache hit skips both
// the (expensive) recompression and the upload, while a max_edge_px change busts
// the key deterministically (it is IN the key, not merely reflected by different
// output bytes).
function uploadedFileCacheKey(
  cacheScope: string,
  mimeType: string,
  data: string,
  maxEdgePx: number,
): string {
  return createHash("sha256")
    .update(cacheScope)
    .update("\0")
    .update(mimeType)
    .update("\0")
    .update(String(maxEdgePx))
    .update("\0")
    .update(data)
    .digest("hex");
}

function rememberUploadedFile(
  uploadCache: Map<string, string>,
  cacheKey: string,
  url: string,
): void {
  // Unconditional LRU cap on whatever Map the caller owns (the identity gate on
  // the former module-global is gone — every per-factory cache is bounded).
  if (!uploadCache.has(cacheKey) && uploadCache.size >= MAX_UPLOADED_FILE_CACHE_ENTRIES) {
    const oldest = uploadCache.keys().next().value;
    if (oldest !== undefined) uploadCache.delete(oldest);
  }
  uploadCache.set(cacheKey, url);
}

// =============================================================================
// Image format gate (fail-closed, runs before upload on every wire path)
//
// The provider accepts only PNG/JPEG/GIF/WebP. An unsupported inline image
// poisons the whole session (it persists in history and fails every subsequent
// request), so the overlay replaces it with a text notice before it can reach
// the wire — including via compaction and bare-Agent direct callers, which both
// route through applyKimiPayloadMutations. The decision is made on the SNIFFED
// bytes (I6): a declared MIME is never trusted. Supported-but-mislabeled images
// are relabeled to their canonical MIME (strict provider whitelists reject the
// alias). Remote (non-data) URLs carry no bytes and pass through unchanged.
//
// The gate does NOT compress or upload — that stays inside the per-protocol
// transformers, which run only when an uploader is present. The gate runs
// unconditionally so a payload with no uploader is still protected.
// =============================================================================

function gateOpenAIImageBlocks(payload: JsonRecord): void {
  if (!Array.isArray(payload.messages)) return;
  for (const message of payload.messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (let i = 0; i < message.content.length; i++) {
      message.content[i] = gateOpenAIImageBlock(message.content[i]);
    }
  }
}

function gateOpenAIImageBlock(block: unknown): unknown {
  if (!isRecord(block) || block.type !== "image_url") return block;
  const field = block.image_url;
  const url =
    typeof field === "string"
      ? field
      : isRecord(field) && typeof field.url === "string"
        ? field.url
        : null;
  if (url === null || url.startsWith("ms://") || !isDataUrl(url)) return block;

  const parsed = parseImageDataUrl(url);
  if (parsed === null) return { type: "text", text: buildMalformedImageNotice(url) };

  const canonical = sniffImageMime(decodeBase64Prefix(parsed.base64));
  if (canonical === null) {
    return { type: "text", text: buildUnsupportedImageNotice(parsed.mimeType) };
  }
  const canonicalUrl = `data:${canonical};base64,${parsed.base64}`;
  if (canonicalUrl === url) return block;
  return typeof field === "string"
    ? { ...block, image_url: canonicalUrl }
    : { ...block, image_url: { ...(field as JsonRecord), url: canonicalUrl } };
}

function gateAnthropicImageBlocks(payload: JsonRecord): void {
  if (!Array.isArray(payload.messages)) return;
  for (const message of payload.messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i];
      if (isRecord(block) && block.type === "tool_result" && Array.isArray(block.content)) {
        for (let j = 0; j < block.content.length; j++) {
          block.content[j] = gateAnthropicImageBlock(block.content[j]);
        }
        continue;
      }
      message.content[i] = gateAnthropicImageBlock(block);
    }
  }
}

function gateAnthropicImageBlock(block: unknown): unknown {
  if (!isRecord(block) || block.type !== "image") return block;
  const source = block.source;
  if (!isRecord(source) || source.type !== "base64") return block;
  const data = source.data;
  if (typeof data !== "string" || typeof source.media_type !== "string") return block;

  const canonical = sniffImageMime(decodeBase64Prefix(data));
  if (canonical === null) {
    return { type: "text", text: buildUnsupportedImageNotice(source.media_type as string) };
  }
  if (source.media_type === canonical) return block;
  return { ...block, source: { ...source, media_type: canonical } };
}

// Compress an inline image's bytes to fit the pixel/byte budget, returning the
// possibly-recoded { mimeType, base64 } to upload. A best-effort passthrough
// (decode failure, already-small) returns the input unchanged.
async function compressInlineImage(
  mimeType: string,
  base64: string,
  maxEdgePx: number,
  signal?: AbortSignal,
): Promise<{ mimeType: string; base64: string }> {
  const result = await compressBase64ForModel(base64, mimeType, { maxEdge: maxEdgePx, signal });
  return { mimeType: result.mimeType, base64: result.base64 };
}

async function transformOpenAIPayloadFiles(
  payload: JsonRecord,
  upload: Uploader,
  uploadCache: Map<string, string>,
  uploadCacheScope: string,
  maxEdgePx: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!Array.isArray(payload.messages)) return;

  for (const message of payload.messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;

    for (const block of message.content) {
      if (!isRecord(block)) continue;
      const key =
        block.type === "image_url" ? "image_url" : block.type === "video_url" ? "video_url" : null;
      if (!key) continue;

      const field = block[key];
      const urlValue =
        typeof field === "string"
          ? field
          : isRecord(field) && typeof field.url === "string"
            ? field.url
            : null;
      if (!urlValue || urlValue.startsWith("ms://")) continue;

      const parsed = parseDataUrl(urlValue);
      if (!parsed) continue;

      // Key on the pre-compression bytes + max_edge_px, then compress only on a
      // cache miss so a repeat image skips both the CPU cost and the upload.
      const cacheKey = uploadedFileCacheKey(
        uploadCacheScope,
        parsed.mimeType,
        parsed.data,
        maxEdgePx,
      );
      const writeUrl = (url: string): void => {
        block[key] = typeof field === "string" ? url : { ...(field as JsonRecord), url };
      };

      const cached = uploadCache.get(cacheKey);
      if (cached !== undefined) {
        writeUrl(cached);
        continue;
      }

      const isImage =
        key === "image_url" && sniffImageMime(decodeBase64Prefix(parsed.data)) !== null;
      const payloadData = isImage
        ? await compressInlineImage(parsed.mimeType, parsed.data, maxEdgePx, signal)
        : { mimeType: parsed.mimeType, base64: parsed.data };
      const result = await upload(payloadData.mimeType, payloadData.base64);
      if (result) {
        rememberUploadedFile(uploadCache, cacheKey, result);
        writeUrl(result);
        continue;
      }
      // upload() returned null -> below the inline threshold. Keep the COMPRESSED
      // bytes on the wire, never the original: threshold applies after
      // compression. Rewrite only when compression actually changed the bytes so
      // an unchanged image stays byte-identical (idempotent).
      if (isImage && payloadData.base64 !== parsed.data) {
        writeUrl(`data:${payloadData.mimeType};base64,${payloadData.base64}`);
      }
    }
  }
}

function isEffectivelyEmptyOpenAIContent(content: unknown): boolean {
  // pi-ai serializes an assistant tool-call message with no text as
  // `content: null`; upstream's kimi trait deletes the key outright
  // (kimi.contrib.ts convertMessage). Treat null/undefined as empty so the
  // omission matches the oracle, not just the empty-string/empty-array shapes.
  if (content === null || content === undefined) return true;
  if (typeof content === "string") return content.trim() === "";
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!isRecord(part) || part.type !== "text") return false;
    if (typeof part.text === "string" && part.text.trim()) return false;
  }
  return true;
}

// $-prefixed tool name -> builtin_function declaration (no params); every other
// tool is left for the schema adapter. Mirrors upstream convertKimiTool.
function toKimiBuiltinIfPrefixed(tool: unknown): unknown {
  if (!isRecord(tool)) return tool;
  const fn = isRecord(tool.function) ? tool.function : undefined;
  const name =
    fn && typeof fn.name === "string"
      ? fn.name
      : typeof tool.name === "string"
        ? tool.name
        : undefined;
  if (name !== undefined && name.startsWith("$")) {
    return { type: "builtin_function", function: { name } };
  }
  return tool;
}

// Normalize a tools array for the kimi override transport: convert $-builtins,
// then run the remaining OpenAI-shaped tools through the schema adapter.
// Idempotent (a builtin stays a builtin; a normalized schema re-normalizes to
// itself).
function normalizeKimiTools(tools: unknown[], cache?: ToolSchemaCache): unknown[] {
  return optimizeToolSchemas(tools.map(toKimiBuiltinIfPrefixed), cache);
}

function normalizeOpenAIAssistantToolCalls(payload: JsonRecord): void {
  if (!Array.isArray(payload.messages)) return;
  for (const message of payload.messages) {
    if (!isRecord(message) || message.role !== "assistant") continue;
    if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    if (isEffectivelyEmptyOpenAIContent(message.content)) {
      delete message.content;
    }
  }
}

async function transformAnthropicPayloadFiles(
  payload: JsonRecord,
  upload: Uploader,
  uploadCache: Map<string, string>,
  uploadCacheScope: string,
  maxEdgePx: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!Array.isArray(payload.messages)) return;

  const transformImageBlock = async (block: unknown): Promise<unknown> => {
    if (!isRecord(block) || block.type !== "image") return block;
    const source = block.source;
    if (!isRecord(source) || source.type !== "base64") return block;
    const mediaType = source.media_type;
    const data = source.data;
    if (typeof mediaType !== "string" || typeof data !== "string") return block;

    const withCacheControl = (next: JsonRecord): JsonRecord => {
      if (block.cache_control !== undefined) next.cache_control = block.cache_control;
      return next;
    };

    const cacheKey = uploadedFileCacheKey(uploadCacheScope, mediaType, data, maxEdgePx);
    const cached = uploadCache.get(cacheKey);
    if (cached !== undefined) {
      return withCacheControl({ type: "image", source: { type: "url", url: cached } });
    }

    const compressed = await compressInlineImage(mediaType, data, maxEdgePx, signal);
    const result = await upload(compressed.mimeType, compressed.base64);
    if (result) {
      rememberUploadedFile(uploadCache, cacheKey, result);
      return withCacheControl({ type: "image", source: { type: "url", url: result } });
    }
    // upload() returned null -> below the inline threshold. Keep the COMPRESSED
    // bytes inline, never the original. Leave an unchanged image byte-identical.
    if (compressed.base64 !== data) {
      return withCacheControl({
        type: "image",
        source: { type: "base64", media_type: compressed.mimeType, data: compressed.base64 },
      });
    }
    return block;
  };

  for (const message of payload.messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;

    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i];
      if (isRecord(block) && block.type === "tool_result" && Array.isArray(block.content)) {
        for (let j = 0; j < block.content.length; j++) {
          block.content[j] = await transformImageBlock(block.content[j]);
        }
        continue;
      }
      message.content[i] = await transformImageBlock(block);
    }
  }
}

// =============================================================================
// Payload mutation pipeline
//
// Applies all Kimi-specific mutations to a provider payload in place. Pure
// given its context: no process.env / fs / network access of its own — every
// side effect enters via ctx.upload or pre-read values in ctx. This makes the
// steps below testable with fixture payloads.
// =============================================================================

// Overlay orchestrator: runs file upload (step 2) then normalizeKimiPayload.
//
// Load-bearing commute invariant (WS-E / advisor #6): upload dispatch rewrites
// ONLY image blocks (image_url/image → ms://); no step inside normalizeKimiPayload
// reads or writes image blocks. So upload and normalizeKimiPayload commute —
// running upload first then normalize (here) is identical to normalize alone
// (the before_provider_request hook), which is exactly what makes the overlay's
// fail-closed double application safe: the overlay normalizes, then the fork's
// onProviderPayload fires the hook which normalizes again, idempotently.
//
// Step 1 (developer→system) now lives inside normalizeKimiPayload and therefore
// runs AFTER upload. That is safe: its `{ ...msg, role: "system" }` shallow
// clone shares the same `content` array reference upload mutated in place, so
// upload's ms:// rewrites survive the role remap.
export async function applyKimiPayloadMutations(
  payload: JsonRecord,
  ctx: KimiPayloadContext,
): Promise<void> {
  // 1. Image format gate (fail-closed): drops unsupported inline images before
  // upload on EVERY wire path, including a payload with no uploader. Runs before
  // the upload block so it sees raw base64, not ms:// handles.
  if (ctx.api === "openai-completions") {
    gateOpenAIImageBlocks(payload);
  } else if (ctx.api === "anthropic-messages") {
    gateAnthropicImageBlocks(payload);
  }

  // 2. File upload + compression dispatch (protocol-specific).
  if (ctx.upload) {
    const uploadCache = ctx.uploadCache ?? new Map<string, string>();
    const uploadCacheScope = ctx.uploadCacheScope ?? "request";
    const maxEdgePx = ctx.imageMaxEdgePx ?? MAX_IMAGE_EDGE_PX;
    if (ctx.api === "openai-completions") {
      await transformOpenAIPayloadFiles(
        payload,
        ctx.upload,
        uploadCache,
        uploadCacheScope,
        maxEdgePx,
        ctx.signal,
      );
    } else if (ctx.api === "anthropic-messages") {
      await transformAnthropicPayloadFiles(
        payload,
        ctx.upload,
        uploadCache,
        uploadCacheScope,
        maxEdgePx,
        ctx.signal,
      );
    }
  }
  normalizeKimiPayload(payload, ctx);
}

// Every Kimi wire transform except file upload. Pure and idempotent: running it
// twice is a no-op on the second pass (all steps are delete/rename/map/merge
// stable under repetition). Returns the payload it normalized so the
// before_provider_request hook can `return normalizeKimiPayload(payload, ctx)`.
export function normalizeKimiPayload(
  payload: JsonRecord,
  ctx: NormalizeKimiPayloadContext,
): JsonRecord {
  // 1. Map unsupported roles: Kimi does not recognize "developer" (OpenAI-specific).
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map((msg) =>
      isRecord(msg) && msg.role === "developer" ? { ...msg, role: "system" } : msg,
    );
  }

  if (ctx.api === "openai-completions") {
    normalizeOpenAIAssistantToolCalls(payload);
    // 64-char tool-call-id cap (§4.4; R4) — history-wide, consistent across the
    // assistant tool_calls[].id and the tool result tool_call_id.
    normalizeKimiToolCallIds(payload);
    // $-prefixed builtins -> builtin_function (no params), then schema-normalize
    // the rest — mirrors upstream convertKimiTool (kimi.contrib.ts:127-142).
    // Applies to top-level tools and mid-conversation message.tools (kimi
    // deferredToolsMode; kimi.contrib.ts:256-258).
    if (Array.isArray(payload.tools)) {
      payload.tools = normalizeKimiTools(payload.tools, ctx.schemaCache);
    }
    if (Array.isArray(payload.messages)) {
      for (const message of payload.messages) {
        if (isRecord(message) && Array.isArray(message.tools)) {
          message.tools = normalizeKimiTools(message.tools);
        }
      }
    }
  } else if (Array.isArray(payload.tools)) {
    // Native anthropic tools carry `input_schema`, not `function.parameters`;
    // the adapter's per-tool guard makes this a no-op there, but keep the pass
    // so any OpenAI-shaped tool is still schema-normalized.
    payload.tools = optimizeToolSchemas(payload.tools, ctx.schemaCache);
  }

  // 3. prompt_cache_key injection. Respect any key already on the payload,
  //    otherwise fall back to the caller-provided cacheKey (sessionId or
  //    explicit options.prompt_cache_key override). Skipped entirely when
  //    cacheRetention is "none" (via options.cacheRetention or
  //    PI_CACHE_RETENTION) so callers can truly disable caching — otherwise
  //    Kimi's native session cache would still fire even if pi-ai's
  //    Anthropic-style cache_control markers are omitted.
  if (ctx.cacheRetention !== "none") {
    const existing = payload.prompt_cache_key;
    const resolved = (typeof existing === "string" && existing) || ctx.cacheKey;
    if (resolved) payload.prompt_cache_key = resolved;
  }

  // 4. Request usage stats on streaming responses (OpenAI only —
  //    Anthropic /messages does not support stream_options).
  if (ctx.api === "openai-completions" && payload.stream === true) {
    payload.stream_options = isRecord(payload.stream_options)
      ? { ...(payload.stream_options as JsonRecord), include_usage: true }
      : { include_usage: true };
  }

  // 5. Spread extra_body into the top-level payload before normalization and
  //    config caps. Top-level fields retain precedence over extra_body.
  if (isRecord(payload.extra_body)) {
    const extraBody = payload.extra_body as JsonRecord;
    delete payload.extra_body;
    for (const [key, value] of Object.entries(extraBody)) {
      if (payload[key] === undefined) {
        payload[key] = value;
      }
    }
  }

  // 6. Normalize deprecated max_tokens (OpenAI path only — Anthropic
  //    /messages uses max_tokens natively).
  if (ctx.api === "openai-completions") {
    if (payload.max_completion_tokens === undefined && typeof payload.max_tokens === "number") {
      payload.max_completion_tokens = payload.max_tokens;
    }
    delete payload.max_tokens;
  }

  const generation = ctx.modelConfig.generation;
  // Official kimi-code sends temperature/top_p only when explicitly configured
  // (env KIMI_MODEL_TEMPERATURE / KIMI_MODEL_TOP_P → generation.*); otherwise it
  // omits them and lets the server apply its own defaults. Mirror that exactly:
  // drop any value pi-ai seeded by default when the user hasn't configured one
  // (the official client does not pin these to 1.0 / 0.95).
  if (generation.temperature !== undefined) payload.temperature = generation.temperature;
  else delete payload.temperature;
  if (generation.topP !== undefined) payload.top_p = generation.topP;
  else delete payload.top_p;
  // Output cap: an explicit cap (KIMI_MODEL_MAX_COMPLETION_TOKENS / config →
  // generation.maxCompletionTokens) is honored as a hardCap on the request value.
  if (generation.maxCompletionTokens !== undefined) {
    const maxTokensKey = ctx.api === "anthropic-messages" ? "max_tokens" : "max_completion_tokens";
    const currentMaxTokens = payload[maxTokensKey];
    payload[maxTokensKey] =
      typeof currentMaxTokens === "number"
        ? Math.min(currentMaxTokens, generation.maxCompletionTokens)
        : generation.maxCompletionTokens;
  }

  // 7. Reasoning effort mapping. Kimi now accepts effort only inside the
  //    thinking object, and only for values advertised by the model catalog.
  delete payload.reasoning_effort;
  if (ctx.modelConfig.supportsThinkingType === "no") {
    delete payload.thinking;
  }
  const resolvedReasoning = resolveThinkingLevel(ctx);
  if (resolvedReasoning) {
    const mapped = resolveReasoningForLevel(resolvedReasoning, ctx.modelConfig);
    if (mapped) {
      const oldThinking = isRecord(payload.thinking) ? payload.thinking : {};
      const effort = ctx.reasoning
        ? mapped.effort
        : (ctx.modelConfig.defaultEffort ?? mapped.effort);
      const effortSupported =
        effort !== null && ctx.modelConfig.supportEfforts?.includes(effort) === true;
      if (ctx.api === "anthropic-messages" && oldThinking.type === "adaptive") {
        // pi-ai >=0.82 builds adaptive thinking for models carrying
        // compat.forceAdaptiveThinking (streamSimpleKimi sets it on the
        // anthropic runtime model). Keep the adaptive shape — effort lives in
        // top-level output_config there, not inside thinking — and only
        // replace it with an explicit disable when the level maps to off.
        if (mapped.enabled) {
          if (effortSupported) payload.output_config = { effort };
          else delete payload.output_config;
        } else {
          payload.thinking = { type: "disabled" };
          delete payload.output_config;
        }
      } else {
        const thinking: JsonRecord = {
          ...oldThinking,
          type: mapped.enabled ? "enabled" : "disabled",
        };
        delete thinking.effort;
        if (!mapped.enabled) delete thinking.keep;
        if (mapped.enabled && effortSupported) {
          thinking.effort = effort;
        }
        if (mapped.enabled && ctx.modelConfig.thinkingKeep) {
          thinking.keep = ctx.modelConfig.thinkingKeep;
        }
        payload.thinking = thinking;
      }
    }
  }

  // Preserved-thinking Kimi endpoints require every replayed assistant turn to
  // carry the reasoning field, including turns whose reasoning delta was empty.
  // pi-ai drops empty thinking blocks while building Chat Completions history,
  // so restore the explicit empty field after the final thinking mode is known.
  // The wire key is the per-factory dialect (R2): the overlay observes the
  // inbound key and threads it via ctx.reasoningKey; an absent field falls back
  // to DEFAULT_REASONING_KEY ("reasoning_content", the key Moonshot Kimi speaks
  // today) so it can never change behavior (B4 fail-closed).
  if (
    ctx.api === "openai-completions" &&
    isRecord(payload.thinking) &&
    payload.thinking.type !== "disabled" &&
    payload.thinking.keep === "all" &&
    Array.isArray(payload.messages)
  ) {
    const reasoningKey = ctx.reasoningKey ?? DEFAULT_REASONING_KEY;
    for (const message of payload.messages) {
      if (
        isRecord(message) &&
        message.role === "assistant" &&
        message[reasoningKey] === undefined
      ) {
        message[reasoningKey] = "";
      }
    }
  }

  // 8. K2.7 Code API constraints: the server rejects tool_choice "required" /
  //    function-specific when thinking is enabled (always-on). temperature/top_p
  //    are handled in step 6 — omitted unless explicitly configured, matching the
  //    official kimi-code client rather than pinned to 1.0/0.95.
  if (payload.tool_choice !== undefined) {
    const tc = payload.tool_choice;
    const isAllowed =
      tc === "auto" ||
      tc === "none" ||
      (isRecord(tc) && (tc.type === "auto" || tc.type === "none"));
    if (!isAllowed) {
      payload.tool_choice = isRecord(tc) ? { type: "auto" } : "auto";
    }
  }

  return payload;
}
