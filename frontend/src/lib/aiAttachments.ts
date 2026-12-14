import { ReadAIAttachmentDataURL } from "../../wailsjs/go/ai/AI";
import type { ai_attachment_svc } from "../../wailsjs/go/models";

export type ChatAttachmentKind = "image" | "text" | "file";

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  kind: ChatAttachmentKind;
  size: number;
  /** 仅前端内存预览用，不持久化到 SQLite / localStorage。 */
  previewUrl?: string;
}

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

export function fromAttachmentMeta(meta: ai_attachment_svc.AttachmentMeta, previewUrl?: string): ChatAttachment {
  const kind: ChatAttachmentKind = meta.kind === "image" || meta.kind === "text" ? meta.kind : "file";
  return {
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    kind,
    size: meta.size,
    previewUrl,
  };
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function fileToDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("failed to read file as data URL"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("failed to read file"));
    reader.readAsDataURL(file);
  });
}

// 内存 LRU 预览缓存：按 attachmentId 缓存 data:<mime>;base64,...，避免重载/重渲染反复跨 IPC 读图，
// 也避免把大体积 base64 写进 Zustand 持久化或 SQLite。单张最大约 13 MB，所以按总长度而不是张数设上限。
const MAX_PREVIEW_CACHE_CHARS = 64 * 1024 * 1024;
const previewDataURLCache = new Map<string, string>();
let previewCacheChars = 0;
const inFlightPreviewLoads = new Map<string, Promise<string | null>>();

export function getCachedAttachmentDataURL(attachmentId: string): string | undefined {
  const cached = previewDataURLCache.get(attachmentId);
  if (cached !== undefined) {
    // LRU touch
    previewDataURLCache.delete(attachmentId);
    previewDataURLCache.set(attachmentId, cached);
  }
  return cached;
}

export function setCachedAttachmentDataURL(attachmentId: string, dataURL: string) {
  if (!attachmentId || !dataURL) return;
  const drop = (id: string) => {
    previewCacheChars -= previewDataURLCache.get(id)?.length ?? 0;
    previewDataURLCache.delete(id);
  };
  drop(attachmentId);
  for (const oldest of previewDataURLCache.keys()) {
    if (previewCacheChars + dataURL.length <= MAX_PREVIEW_CACHE_CHARS) break;
    drop(oldest);
  }
  previewDataURLCache.set(attachmentId, dataURL);
  previewCacheChars += dataURL.length;
}

export async function loadAttachmentDataURL(convId: number, attachmentId: string): Promise<string | null> {
  const cached = getCachedAttachmentDataURL(attachmentId);
  if (cached) return cached;

  const existing = inFlightPreviewLoads.get(attachmentId);
  if (existing) return existing;

  const req = ReadAIAttachmentDataURL(convId, attachmentId)
    .then((url) => {
      if (url) {
        setCachedAttachmentDataURL(attachmentId, url);
        return url;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inFlightPreviewLoads.delete(attachmentId);
    });

  inFlightPreviewLoads.set(attachmentId, req);
  return req;
}

export function clearAttachmentPreviewCacheForTest() {
  previewDataURLCache.clear();
  previewCacheChars = 0;
  inFlightPreviewLoads.clear();
}

export interface AttachmentBlockLike {
  type: string;
  content: string;
  attachmentId?: string;
  attachmentName?: string;
  attachmentMime?: string;
  attachmentKind?: ChatAttachmentKind;
  attachmentSize?: number;
}

export function attachmentToContentBlock(att: ChatAttachment): AttachmentBlockLike {
  return {
    type: "attachment",
    content: "",
    attachmentId: att.id,
    attachmentName: att.name,
    attachmentMime: att.mimeType,
    attachmentKind: att.kind,
    attachmentSize: att.size,
  };
}

export function extractAttachmentsFromBlocks(blocks: readonly AttachmentBlockLike[] | undefined): ChatAttachment[] {
  if (!blocks || blocks.length === 0) return [];
  const out: ChatAttachment[] = [];
  for (const b of blocks) {
    if (b.type !== "attachment" || !b.attachmentId) continue;
    const kind: ChatAttachmentKind =
      b.attachmentKind === "image" || b.attachmentKind === "text" ? b.attachmentKind : "file";
    out.push({
      id: b.attachmentId,
      name: b.attachmentName || b.attachmentId,
      mimeType: b.attachmentMime || "application/octet-stream",
      kind,
      size: b.attachmentSize ?? 0,
      previewUrl: getCachedAttachmentDataURL(b.attachmentId),
    });
  }
  return out;
}
