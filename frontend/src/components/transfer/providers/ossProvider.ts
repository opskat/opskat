import { OSSListBuckets, OSSListObjects } from "../../../../wailsjs/go/oss/OSS";
import { oss_svc } from "../../../../wailsjs/go/models";
import type { ListDirResult, TransferEntry, TransferProviderContext, TransferSourceProvider } from "./types";

const OSS_PAGE_SIZE = 200;

/**
 * 解析对象存储路径：
 * - "" / "/" → bucket 列表层（bucket = "", prefix = ""）
 * - "/my-bucket" → bucket = "my-bucket", prefix = ""
 * - "/my-bucket/a/b" → bucket = "my-bucket", prefix = "a/b/"
 */
export function parseOssTransferPath(dir: string): { bucket: string; prefix: string } {
  const trimmed = dir.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed) return { bucket: "", prefix: "" };
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { bucket: trimmed, prefix: "" };
  }
  const bucket = trimmed.slice(0, slashIdx);
  const rest = trimmed.slice(slashIdx + 1).replace(/^\/+/, "");
  return { bucket, prefix: rest ? `${rest}/` : "" };
}

export function formatOssTransferPath(bucket: string, prefix: string): string {
  if (!bucket) return "/";
  const cleanPrefix = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
  return cleanPrefix ? `/${bucket}/${cleanPrefix}` : `/${bucket}`;
}

export const ossProvider: TransferSourceProvider = {
  kind: "oss",
  extraColumnLabelKey: "transfer.columns.ossStorageClass",
  treeRootLabelKey: "transfer.tree.buckets",

  getRootPath(): string {
    return "/";
  },

  async getHomeDir(): Promise<string> {
    return "/";
  },

  normalizePath(baseDir: string, input: string): string {
    const trimmed = input.trim();
    if (!trimmed || trimmed === "/") return "/";
    const combined = trimmed.startsWith("/") ? trimmed : `${baseDir === "/" ? "" : baseDir}/${trimmed}`;
    const segments = combined.split("/").filter(Boolean);
    const stack: string[] = [];
    for (const seg of segments) {
      if (seg === ".") continue;
      if (seg === "..") {
        stack.pop();
        continue;
      }
      stack.push(seg);
    }
    return stack.length === 0 ? "/" : `/${stack.join("/")}`;
  },

  getParentPath(dir: string): string | null {
    const { bucket, prefix } = parseOssTransferPath(dir);
    if (!bucket) return null;
    if (!prefix) return "/";
    const segments = prefix.replace(/\/+$/, "").split("/").filter(Boolean);
    segments.pop();
    return segments.length === 0 ? `/${bucket}` : `/${bucket}/${segments.join("/")}`;
  },

  async listDir(ctx: TransferProviderContext, dir: string, cursor?: string): Promise<ListDirResult> {
    if (ctx.source.kind !== "oss") {
      throw new Error("OSS provider requires an OSS source");
    }
    const { assetId } = ctx.source;
    const { bucket, prefix } = parseOssTransferPath(dir);

    if (!bucket) {
      const buckets = await OSSListBuckets(assetId);
      const entries: TransferEntry[] = (buckets ?? []).map((b) => ({
        path: `/${b.name}`,
        name: b.name,
        isDir: true,
        isBucket: true,
        size: 0,
        modTime: b.creationDate ?? 0,
        extra: "",
      }));
      return { entries, nextCursor: null, truncated: false };
    }

    const res = await OSSListObjects(
      oss_svc.ListObjectsRequest.createFrom({
        assetId,
        bucket,
        prefix,
        maxKeys: OSS_PAGE_SIZE,
        continuationToken: cursor ?? "",
      })
    );

    const entries: TransferEntry[] = [];
    for (const p of res.prefixes ?? []) {
      const clean = p.replace(/\/+$/, "");
      const name = clean.slice(prefix.length).replace(/^\/+/, "") || clean;
      entries.push({
        path: formatOssTransferPath(bucket, p),
        name,
        isDir: true,
        size: 0,
        modTime: 0,
        extra: "",
      });
    }

    for (const obj of res.objects ?? []) {
      if (obj.isPrefix || obj.key === prefix) continue;
      const name = obj.key.startsWith(prefix) ? obj.key.slice(prefix.length) : obj.key;
      if (!name) continue;
      entries.push({
        path: `/${bucket}/${obj.key}`,
        name,
        isDir: false,
        size: obj.size ?? 0,
        modTime: obj.lastModified ?? 0,
        extra: obj.storageClass ?? "",
      });
    }

    return {
      entries,
      nextCursor: res.nextContinuationToken || null,
      truncated: Boolean(res.isTruncated),
    };
  },

  async listSubdirs(ctx: TransferProviderContext, dir: string): Promise<TransferEntry[]> {
    const { entries } = await this.listDir(ctx, dir);
    return entries.filter((e) => e.isDir);
  },
};
