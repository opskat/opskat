import type { TransferSource } from "@/stores/tabStore";

export type TransferSide = "left" | "right";
export type SortField = "name" | "size" | "modTime" | "extra";
export type SortDir = "asc" | "desc";

export interface TransferEntry {
  /** 条目完整路径（用作唯一键、导航目标、选择与树节点路径）。 */
  path: string;
  /** 显示名称。 */
  name: string;
  isDir: boolean;
  size: number;
  /** Unix 时间戳（秒），未知时为 0。 */
  modTime: number;
  /** 第四列文本：本机为类型/扩展名、SSH 为权限、对象存储为存储类型。 */
  extra: string;
  /** 仅对象存储 bucket 列表层为 true。 */
  isBucket?: boolean;
}

export interface ListDirResult {
  entries: TransferEntry[];
  nextCursor?: string | null;
  truncated?: boolean;
}

export interface TransferProviderContext {
  source: TransferSource;
  sessionId?: string | null;
}

/**
 * 统一的来源提供者接口：屏蔽本机、SSH、对象存储的列目录与路径规范差异，
 * 后续任务（同侧操作、跨侧传输）在此接口上继续扩展。
 */
export interface TransferSourceProvider {
  readonly kind: "local" | "ssh" | "oss";
  /** 第四列表头的 i18n key。 */
  readonly extraColumnLabelKey: string;
  /** 树顶层的 i18n key。 */
  readonly treeRootLabelKey: string;
  /** 返回当前路径体系的根路径。 */
  getRootPath(currentDir?: string): string;
  /** 解析该来源的起始/主目录。 */
  getHomeDir(ctx: TransferProviderContext): Promise<string>;
  /** 规范化用户输入的路径。 */
  normalizePath(baseDir: string, input: string): string;
  /** 返回父目录；已在根层则返回 null。 */
  getParentPath(dir: string): string | null;
  /** 列出目录内容（对象存储支持分页游标）。 */
  listDir(ctx: TransferProviderContext, dir: string, cursor?: string): Promise<ListDirResult>;
  /** 列出目录树子目录。 */
  listSubdirs(ctx: TransferProviderContext, dir: string): Promise<TransferEntry[]>;
}

/** 对条目排序：文件夹/前缀始终排在文件/对象之前。 */
export function sortTransferEntries(entries: TransferEntry[], field: SortField, dir: SortDir): TransferEntry[] {
  const factor = dir === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    switch (field) {
      case "name":
        cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
        break;
      case "size":
        cmp = a.size - b.size;
        break;
      case "modTime":
        cmp = a.modTime - b.modTime;
        break;
      case "extra":
        cmp = a.extra.localeCompare(b.extra, undefined, { sensitivity: "base" });
        break;
    }
    if (cmp !== 0) return cmp * factor;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
}
