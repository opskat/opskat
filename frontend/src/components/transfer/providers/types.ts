import type { TransferSource } from "@/stores/tabStore";
import type { FilePropertiesData, PermissionApplyData } from "@/components/terminal/file-manager/PermissionDialog";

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

export interface TransferCapabilities {
  canCreateFile: boolean;
  canCreateFolder: boolean;
  canRename: boolean;
  canDelete: boolean;
  /** 删除是否为移到系统废纸篓（false 表示永久删除）。 */
  deleteIsTrash: boolean;
  /** 永久删除单项确认说明的 i18n key。 */
  permanentDeleteSingleKey?: string;
  /** 永久删除多项确认说明的 i18n key。 */
  permanentDeleteMultiKey?: string;
  canCopyPaste: boolean;
  canOpenDefault: boolean;
  canReveal: boolean;
  canEditRemote: boolean;
  canCopyLink: boolean;
  canPermissions: boolean;
  canProperties: boolean;
}

export interface TargetStatResult {
  path: string;
  exists: boolean;
  isDir: boolean;
  size: number;
  modTime: number;
  keepBothPath?: string;
  error?: string;
}

export interface DeleteItemResult {
  path: string;
  name: string;
  error?: string;
}

export interface PasteResolvedItem {
  source: TransferEntry;
  targetPath: string;
}

/**
 * 统一的来源提供者接口：屏蔽本机、SSH、对象存储的列目录、路径规范与同侧操作差异，
 * 组件依据 provider 声明的能力渲染菜单与分发操作，不按 kind 字符串分支。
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
  /** 拼接目录与子项名。 */
  joinPath(dir: string, name: string): string;
  /** 返回父目录；已在根层则返回 null。 */
  getParentPath(dir: string): string | null;
  /** 列出目录内容（对象存储支持分页游标）。 */
  listDir(ctx: TransferProviderContext, dir: string, cursor?: string): Promise<ListDirResult>;
  /** 列出目录树子目录。 */
  listSubdirs(ctx: TransferProviderContext, dir: string): Promise<TransferEntry[]>;

  /** 解析该来源当前环境下的能力集合（例如本机在 Windows 下不支持权限）。 */
  getCapabilities(ctx: TransferProviderContext): Promise<TransferCapabilities>;
  /** 当前目录是否允许写入（如对象存储 bucket 列表层、Windows 盘符根层不可写）。 */
  canWriteInDir(dir: string): boolean;
  /** 该条目是否允许重命名/删除/复制/剪切（如对象存储 bucket 行只能进入）。 */
  isEntryMutable(entry: TransferEntry): boolean;
  /** 该条目是否支持查看属性。 */
  canShowProperties(entry: TransferEntry): boolean;

  mkdir(ctx: TransferProviderContext, dir: string, name: string): Promise<string>;
  createFile?(ctx: TransferProviderContext, dir: string, name: string): Promise<string>;
  rename(ctx: TransferProviderContext, entry: TransferEntry, newName: string): Promise<string>;
  deleteItems(ctx: TransferProviderContext, entries: TransferEntry[]): Promise<DeleteItemResult[]>;
  statTargets(ctx: TransferProviderContext, targetPaths: string[]): Promise<TargetStatResult[]>;
  pasteItems(
    ctx: TransferProviderContext,
    targetDir: string,
    mode: "copy" | "cut",
    items: PasteResolvedItem[]
  ): Promise<void>;

  openDefault?(ctx: TransferProviderContext, entry: TransferEntry): Promise<void>;
  reveal?(ctx: TransferProviderContext, entry: TransferEntry): Promise<void>;
  editRemote?(ctx: TransferProviderContext, entry: TransferEntry): Promise<void>;
  editRemoteExternal?(ctx: TransferProviderContext, entry: TransferEntry, editorId?: string): Promise<void>;
  copyLink?(ctx: TransferProviderContext, entry: TransferEntry): Promise<string>;
  getProperties?(ctx: TransferProviderContext, entry: TransferEntry): Promise<FilePropertiesData>;
  applyPermissions?(ctx: TransferProviderContext, req: PermissionApplyData): Promise<void>;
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
