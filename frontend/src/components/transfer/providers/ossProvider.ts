import {
  OSSCopyObject,
  OSSCreateFolder,
  OSSListBuckets,
  OSSListObjects,
  OSSMoveObject,
  OSSPresignGet,
  OSSRemoveObject,
  OSSRemoveObjects,
  OSSStatObject,
} from "../../../../wailsjs/go/oss/OSS";
import { oss_svc } from "../../../../wailsjs/go/models";
import { keepBothKey } from "@/components/oss/useOssTargetResolver";
import { errorMessage } from "@/lib/errorMessage";
import type {
  DeleteItemResult,
  ListDirResult,
  PasteResolvedItem,
  TargetStatResult,
  TransferCapabilities,
  TransferEntry,
  TransferProviderContext,
  TransferSourceProvider,
} from "./types";

const OSS_PAGE_SIZE = 200;
const MAX_KEEP_BOTH_ATTEMPTS = 1000;
const DEFAULT_PRESIGN_EXPIRY_SECS = 3600;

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

export function parseOssEntryPath(entryPath: string): { bucket: string; key: string } {
  const trimmed = entryPath.replace(/^\/+/, "");
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) return { bucket: trimmed, key: "" };
  return {
    bucket: trimmed.slice(0, slashIdx),
    key: trimmed.slice(slashIdx + 1),
  };
}

function requireOssAssetId(ctx: TransferProviderContext): number {
  if (ctx.source.kind !== "oss") {
    throw new Error("OSS provider requires an OSS source");
  }
  return ctx.source.assetId;
}

async function listAllKeysUnderPrefix(assetId: number, bucket: string, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  const visit = async (currentPrefix: string): Promise<void> => {
    let cursor = "";
    do {
      const result = await OSSListObjects(
        oss_svc.ListObjectsRequest.createFrom({
          assetId,
          bucket,
          prefix: currentPrefix,
          maxKeys: OSS_PAGE_SIZE,
          continuationToken: cursor,
        })
      );
      keys.push(...(result.objects ?? []).map((o) => o.key));
      for (const child of result.prefixes ?? []) {
        await visit(child);
      }
      cursor = result.isTruncated ? (result.nextContinuationToken ?? "") : "";
    } while (cursor);
  };
  await visit(prefix);
  return keys;
}

const OSS_CAPABILITIES: TransferCapabilities = {
  canCreateFile: false,
  canCreateFolder: true,
  canRename: true,
  canDelete: true,
  deleteIsTrash: false,
  permanentDeleteSingleKey: "transfer.confirm.deleteOSSSingle",
  permanentDeleteMultiKey: "transfer.confirm.deleteOSSDesc",
  canCopyPaste: true,
  canOpenDefault: false,
  canReveal: false,
  canEditRemote: false,
  canCopyLink: true,
  canPermissions: false,
  canProperties: true,
};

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

  joinPath(dir: string, name: string): string {
    const { bucket, prefix } = parseOssTransferPath(dir);
    if (!bucket) return `/${name}`;
    return formatOssTransferPath(bucket, `${prefix}${name}`);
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
    const assetId = requireOssAssetId(ctx);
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

  async getCapabilities(): Promise<TransferCapabilities> {
    return OSS_CAPABILITIES;
  },

  canWriteInDir(dir: string): boolean {
    return parseOssTransferPath(dir).bucket !== "";
  },

  isEntryMutable(entry: TransferEntry): boolean {
    return !entry.isBucket;
  },

  canShowProperties(entry: TransferEntry): boolean {
    return !entry.isBucket && !entry.isDir;
  },

  async mkdir(ctx, dir, name) {
    const assetId = requireOssAssetId(ctx);
    const { bucket, prefix } = parseOssTransferPath(dir);
    const leaf = name.trim().replace(/^\/+|\/+$/g, "");
    if (!bucket || !leaf) {
      throw new Error("bucket and folder name are required");
    }
    await OSSCreateFolder({ assetId, bucket, prefix: `${prefix}${leaf}/` });
    return formatOssTransferPath(bucket, `${prefix}${leaf}`);
  },

  async rename(ctx, entry, newName) {
    const assetId = requireOssAssetId(ctx);
    const { bucket, key } = parseOssEntryPath(entry.path);
    const cleanKey = key.replace(/\/+$/, "");
    const slash = cleanKey.lastIndexOf("/");
    const parentPrefix = slash === -1 ? "" : cleanKey.slice(0, slash + 1);
    const dstKey = `${parentPrefix}${newName}`;

    if (!entry.isDir) {
      if (cleanKey === dstKey) {
        return `/${bucket}/${dstKey}`;
      }
      await OSSMoveObject({
        assetId,
        srcBucket: bucket,
        srcKey: cleanKey,
        dstBucket: bucket,
        dstKey,
      });
      return `/${bucket}/${dstKey}`;
    }

    // 前缀重命名：遍历旧前缀下所有对象并移动到新前缀；空目录则直接创建新前缀，最后清理旧占位对象
    const srcPrefix = `${cleanKey}/`;
    const dstPrefix = `${dstKey}/`;
    if (srcPrefix === dstPrefix) {
      return formatOssTransferPath(bucket, dstKey);
    }
    const keys = await listAllKeysUnderPrefix(assetId, bucket, srcPrefix);
    if (keys.length === 0) {
      await OSSCreateFolder({ assetId, bucket, prefix: dstPrefix });
    } else {
      for (const k of keys) {
        const suffix = k.slice(srcPrefix.length);
        await OSSMoveObject({
          assetId,
          srcBucket: bucket,
          srcKey: k,
          dstBucket: bucket,
          dstKey: `${dstPrefix}${suffix}`,
        });
      }
    }
    if (srcPrefix !== dstPrefix) {
      await OSSRemoveObject({ assetId, bucket, key: srcPrefix });
    }
    return formatOssTransferPath(bucket, dstKey);
  },

  async deleteItems(ctx, entries): Promise<DeleteItemResult[]> {
    const assetId = requireOssAssetId(ctx);
    const results: DeleteItemResult[] = [];

    const fileEntries = entries.filter((e) => !e.isDir && !e.isBucket);
    const dirEntries = entries.filter((e) => e.isDir && !e.isBucket);

    // 删除文件对象：按 bucket 分组，单项走 OSSRemoveObject、多项走 OSSRemoveObjects
    const filesByBucket = new Map<string, Array<{ entry: TransferEntry; key: string }>>();
    for (const entry of fileEntries) {
      const { bucket, key } = parseOssEntryPath(entry.path);
      const list = filesByBucket.get(bucket) ?? [];
      list.push({ entry, key });
      filesByBucket.set(bucket, list);
    }

    for (const [bucket, items] of filesByBucket.entries()) {
      try {
        if (items.length === 1) {
          await OSSRemoveObject({ assetId, bucket, key: items[0].key });
        } else {
          await OSSRemoveObjects({ assetId, bucket, keys: items.map((i) => i.key) });
        }
        for (const item of items) {
          results.push({ path: item.entry.path, name: item.entry.name });
        }
      } catch (err) {
        const msg = errorMessage(err);
        for (const item of items) {
          results.push({ path: item.entry.path, name: item.entry.name, error: msg });
        }
      }
    }

    // 删除前缀：收集前缀下全部对象后批量删除
    for (const entry of dirEntries) {
      const { bucket, key } = parseOssEntryPath(entry.path);
      const prefix = `${key.replace(/\/+$/, "")}/`;
      try {
        const keys = await listAllKeysUnderPrefix(assetId, bucket, prefix);
        if (!keys.includes(prefix)) keys.push(prefix);
        await OSSRemoveObjects({ assetId, bucket, keys });
        results.push({ path: entry.path, name: entry.name });
      } catch (err) {
        results.push({ path: entry.path, name: entry.name, error: errorMessage(err) });
      }
    }

    return results;
  },

  async statTargets(ctx, targetPaths): Promise<TargetStatResult[]> {
    const assetId = requireOssAssetId(ctx);
    const findTarget = async (
      bucket: string,
      key: string
    ): Promise<{ isDir: boolean; size: number; modTime: number } | undefined> => {
      const page = await OSSListObjects(
        oss_svc.ListObjectsRequest.createFrom({
          assetId,
          bucket,
          prefix: key,
          maxKeys: 1,
          continuationToken: "",
        })
      );
      const exactObj = page.objects?.find((o) => o.key === key);
      if (exactObj) {
        return { isDir: false, size: exactObj.size, modTime: exactObj.lastModified };
      }
      const dirPrefix = `${key.replace(/\/+$/, "")}/`;
      if (page.prefixes?.includes(dirPrefix)) {
        return { isDir: true, size: 0, modTime: 0 };
      }
      // 当同前缀存在字典序小于 '/' 的兄弟键（如 "report-old.txt"）时，maxKeys=1 会截断在它前面，需按 dirPrefix 复核。
      const hasSiblingWithKeyPrefix =
        (page.objects?.some((o) => o.key.startsWith(key)) ?? false) ||
        (page.prefixes?.some((p) => p.startsWith(key)) ?? false);
      if (dirPrefix !== key && hasSiblingWithKeyPrefix) {
        const dirPage = await OSSListObjects(
          oss_svc.ListObjectsRequest.createFrom({
            assetId,
            bucket,
            prefix: dirPrefix,
            maxKeys: 1,
            continuationToken: "",
          })
        );
        if (
          dirPage.objects?.some((o) => o.key.startsWith(dirPrefix)) ||
          dirPage.prefixes?.some((p) => p.startsWith(dirPrefix))
        ) {
          return { isDir: true, size: 0, modTime: 0 };
        }
      }
      return undefined;
    };

    const results: TargetStatResult[] = [];
    for (const targetPath of targetPaths) {
      const { bucket, key } = parseOssEntryPath(targetPath);
      try {
        const existing = await findTarget(bucket, key);
        if (!existing) {
          results.push({ path: targetPath, exists: false, isDir: false, size: 0, modTime: 0 });
          continue;
        }
        let keepBothPath: string | undefined;
        for (let attempt = 0; attempt < MAX_KEEP_BOTH_ATTEMPTS; attempt++) {
          const candidateKey = keepBothKey(key, attempt);
          if (!(await findTarget(bucket, candidateKey))) {
            keepBothPath = `/${bucket}/${candidateKey}`;
            break;
          }
        }
        results.push({
          path: targetPath,
          exists: true,
          isDir: existing.isDir,
          size: existing.size,
          modTime: existing.modTime,
          keepBothPath,
        });
      } catch (err) {
        results.push({
          path: targetPath,
          exists: false,
          isDir: false,
          size: 0,
          modTime: 0,
          error: errorMessage(err),
        });
      }
    }
    return results;
  },

  async pasteItems(ctx, _targetDir, mode, items: PasteResolvedItem[]) {
    const assetId = requireOssAssetId(ctx);
    const op = mode === "copy" ? OSSCopyObject : OSSMoveObject;
    for (const { source, targetPath } of items) {
      const src = parseOssEntryPath(source.path);
      const dst = parseOssEntryPath(targetPath);
      if (!source.isDir) {
        // 同桶同键直接跳过：OSSMoveObject 先 copy 再 remove，对自身执行会永久删除源对象。
        if (src.bucket === dst.bucket && src.key === dst.key) {
          continue;
        }
        await op({
          assetId,
          srcBucket: src.bucket,
          srcKey: src.key,
          dstBucket: dst.bucket,
          dstKey: dst.key,
        });
      } else {
        const srcPrefix = `${src.key.replace(/\/+$/, "")}/`;
        const dstPrefix = `${dst.key.replace(/\/+$/, "")}/`;
        if (src.bucket === dst.bucket && (dstPrefix === srcPrefix || dstPrefix.startsWith(srcPrefix))) {
          throw new Error(
            `Cannot ${mode === "copy" ? "copy" : "move"} folder into itself or its subfolder: ${targetPath}`
          );
        }
        const keys = await listAllKeysUnderPrefix(assetId, src.bucket, srcPrefix);
        if (keys.length === 0) {
          await OSSCreateFolder({ assetId, bucket: dst.bucket, prefix: dstPrefix });
        } else {
          for (const k of keys) {
            const suffix = k.slice(srcPrefix.length);
            await op({
              assetId,
              srcBucket: src.bucket,
              srcKey: k,
              dstBucket: dst.bucket,
              dstKey: `${dstPrefix}${suffix}`,
            });
          }
        }
        if (mode === "cut" && (src.bucket !== dst.bucket || srcPrefix !== dstPrefix)) {
          await OSSRemoveObject({ assetId, bucket: src.bucket, key: srcPrefix });
        }
      }
    }
  },

  async copyLink(ctx, entry) {
    const assetId = requireOssAssetId(ctx);
    const { bucket, key } = parseOssEntryPath(entry.path);
    return OSSPresignGet({ assetId, bucket, key, expirySecs: DEFAULT_PRESIGN_EXPIRY_SECS });
  },

  async getProperties(ctx, entry) {
    const assetId = requireOssAssetId(ctx);
    const { bucket, key } = parseOssEntryPath(entry.path);
    const obj = await OSSStatObject({ assetId, bucket, key });
    return {
      path: entry.path,
      name: entry.name,
      size: obj.size,
      isDir: false,
      modTime: obj.lastModified,
      storageClass: obj.storageClass,
      contentType: obj.contentType,
      etag: obj.etag,
    };
  },
};
