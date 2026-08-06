// Early image gating + compression for the input and context ingestion layers
// (C4c). These run BEFORE the wire backstop (payload.ts) so a user sees the
// refusal/caption immediately and the compressed bytes enter history early. The
// wire backstop remains the fail-closed owner; this layer is best-effort UX.
//
// The gate decides on the SNIFFED bytes (I6) exactly like the wire backstop.
// Unsupported/undecodable images become a text notice; supported images are
// canonicalized and compressed within the pixel/byte budget, with a caption so
// compression is never silent. Consecutive duplicate images in one content array
// are de-duplicated (a common tool-output pattern).

import type { ImageContent } from "@earendil-works/pi-ai";

import {
  buildImageCompressionCaption,
  compressBase64ForModel,
  IMAGE_BYTE_BUDGET,
} from "./image-compress.ts";
import {
  buildUnsupportedImageNotice,
  decodeBase64Prefix,
  normalizeImageMime,
  sniffImageMime,
} from "./image-policy.ts";

type TextPart = { type: "text"; text: string };
type ContentPart = TextPart | ImageContent;

interface ProcessedImage {
  // The kept (canonicalized, possibly compressed) image, or undefined when the
  // image was refused.
  image?: ImageContent;
  // A text notice to surface when the image was refused.
  notice?: string;
  // A caption to surface when the image was compressed.
  caption?: string;
  // Whether the image's bytes/mimeType differ from the input (or it was
  // refused). Callers use this directly instead of re-comparing image.data /
  // image.mimeType against the input themselves — computed here from every
  // source of a wire-visible change: a refusal, a compression caption, AND a
  // canonical-mimeType relabel (a supported-but-mislabeled image, e.g.
  // declared image/jpeg but actually PNG bytes, is relabeled even when
  // compressBase64ForModel itself reports no byte change).
  changed: boolean;
}

async function processImage(image: ImageContent, maxEdgePx: number): Promise<ProcessedImage> {
  const canonical = sniffImageMime(decodeBase64Prefix(image.data));
  if (canonical === null) {
    return {
      notice: buildUnsupportedImageNotice(normalizeImageMime(image.mimeType)),
      changed: true,
    };
  }
  const result = await compressBase64ForModel(image.data, canonical, {
    maxEdge: maxEdgePx,
    byteBudget: IMAGE_BYTE_BUDGET,
  });
  const kept: ImageContent = { type: "image", data: result.base64, mimeType: result.mimeType };
  const relabeled = kept.mimeType !== image.mimeType;
  if (!result.changed) return { image: kept, changed: relabeled };
  return {
    image: kept,
    changed: true,
    caption: buildImageCompressionCaption({
      original: {
        width: result.originalWidth,
        height: result.originalHeight,
        byteLength: result.originalByteLength,
        mimeType: canonical,
      },
      final: {
        width: result.width,
        height: result.height,
        byteLength: result.finalByteLength,
        mimeType: result.mimeType,
      },
    }),
  };
}

export interface SanitizedInput {
  images: ImageContent[];
  // Notices (refusals) and captions (compressions) to fold into the input text.
  notes: string[];
  changed: boolean;
}

// Input layer: gate + compress user-attached images. Refusals and captions are
// returned as notes for the caller to append to the input text.
export async function sanitizeInputImages(
  images: readonly ImageContent[],
  maxEdgePx: number,
): Promise<SanitizedInput> {
  const out: ImageContent[] = [];
  const notes: string[] = [];
  let changed = false;
  let lastData: string | null = null;
  for (const image of images) {
    if (image.data === lastData) {
      changed = true; // consecutive duplicate dropped
      continue;
    }
    const processed = await processImage(image, maxEdgePx);
    if (processed.notice !== undefined) {
      notes.push(processed.notice);
      changed = true;
      lastData = null;
      continue;
    }
    if (processed.image !== undefined) {
      if (processed.caption !== undefined) notes.push(processed.caption);
      if (processed.changed) changed = true;
      out.push(processed.image);
      lastData = processed.image.data;
    }
  }
  return { images: out, notes, changed };
}

function isImagePart(part: unknown): part is ImageContent {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "image" &&
    typeof (part as { data?: unknown }).data === "string"
  );
}

async function sanitizeContentParts(
  parts: readonly ContentPart[],
  maxEdgePx: number,
): Promise<{ parts: ContentPart[]; changed: boolean }> {
  const out: ContentPart[] = [];
  let changed = false;
  let lastImageData: string | null = null;
  for (const part of parts) {
    if (!isImagePart(part)) {
      out.push(part);
      lastImageData = null;
      continue;
    }
    if (part.data === lastImageData) {
      changed = true; // consecutive duplicate image dropped
      continue;
    }
    const processed = await processImage(part, maxEdgePx);
    if (processed.notice !== undefined) {
      out.push({ type: "text", text: processed.notice });
      changed = true;
      lastImageData = null;
      continue;
    }
    if (processed.image !== undefined) {
      if (processed.caption !== undefined) {
        out.push({ type: "text", text: processed.caption });
      }
      if (processed.changed) changed = true;
      out.push(processed.image);
      lastImageData = processed.image.data;
    }
  }
  return { parts: out, changed };
}

// Context layer: sanitize images in every array-content message (user +
// toolResult). Returns a fresh message array — stored history is never rewritten
// in place. `changed` is false when nothing needed sanitizing (the caller then
// returns undefined and leaves the context untouched). Generic over the message
// type so the caller's AgentMessage[] flows through unchanged.
export async function sanitizeContextImages<T>(
  messages: readonly T[],
  maxEdgePx: number,
): Promise<{ messages: T[]; changed: boolean }> {
  const out: T[] = [];
  let changed = false;
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      out.push(message);
      continue;
    }
    const result = await sanitizeContentParts(content as ContentPart[], maxEdgePx);
    if (!result.changed) {
      out.push(message);
      continue;
    }
    changed = true;
    out.push({ ...message, content: result.parts });
  }
  return { messages: out, changed };
}
