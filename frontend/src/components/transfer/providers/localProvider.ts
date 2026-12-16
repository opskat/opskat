import {
  ApplyPermissions,
  Capabilities,
  Copy,
  CreateFile,
  HomeDir,
  ListDir,
  Mkdir,
  Move,
  OpenDefault,
  Properties,
  Rename,
  Reveal,
  StatTargets,
  Trash,
} from "../../../../wailsjs/go/localfs/LocalFS";
import { localfs_svc } from "../../../../wailsjs/go/models";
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

const WINDOWS_DRIVE_RE = /^[A-Za-z]:([\\/]|$)/;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:\\?$/;

function isWindowsStylePath(path: string): boolean {
  return WINDOWS_DRIVE_RE.test(path) || path.includes("\\");
}

function fileTypeLabel(name: string, isDir: boolean): string {
  if (isDir) return "";
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toUpperCase();
}

function joinLocalPath(dir: string, name: string): string {
  // Windows 根层（dir === ""）列出的盘符本身就是 "C:\\" 形式
  if (!dir) return name;
  if (isWindowsStylePath(dir)) {
    const clean = dir.endsWith("\\") || dir.endsWith("/") ? dir.slice(0, -1) : dir;
    return `${clean}\\${name}`;
  }
  return dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`;
}

function getLocalParent(path: string): string | null {
  if (!path) return null;
  if (isWindowsStylePath(path)) {
    const trimmed = path.replace(/[\\/]+$/, "");
    // 盘符根（如 C:）的上一级是空串（Windows 盘符列表）
    if (/^[A-Za-z]:$/.test(trimmed)) return "";
    const sepIdx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
    if (sepIdx <= 2) return `${trimmed.slice(0, 2)}\\`;
    return trimmed.slice(0, sepIdx);
  }
  if (path === "/") return null;
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

export const localProvider: TransferSourceProvider = {
  kind: "local",
  extraColumnLabelKey: "transfer.columns.localType",
  treeRootLabelKey: "transfer.tree.root",

  getRootPath(currentDir?: string): string {
    if (!currentDir) return "";
    if (isWindowsStylePath(currentDir)) return "";
    return "/";
  },

  async getHomeDir(): Promise<string> {
    return HomeDir();
  },

  normalizePath(baseDir: string, input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return baseDir;
    if (isWindowsStylePath(trimmed) || isWindowsStylePath(baseDir)) {
      if (trimmed === "/" || trimmed === "\\") return "";
      const normalized = trimmed.replace(/\//g, "\\");
      if (WINDOWS_DRIVE_RE.test(normalized)) {
        if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}\\`;
        return normalized.length > 3 ? normalized.replace(/\\+$/, "") : normalized;
      }
      if (!baseDir) return normalized;
      const base = baseDir.replace(/\\+$/, "");
      return `${base}\\${normalized}`;
    }
    const combined = trimmed.startsWith("/") ? trimmed : `${baseDir === "/" ? "" : baseDir}/${trimmed}`;
    const parts = combined.split("/");
    const stack: string[] = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        stack.pop();
        continue;
      }
      stack.push(part);
    }
    return "/" + stack.join("/");
  },

  joinPath(dir: string, name: string): string {
    return joinLocalPath(dir, name);
  },

  getParentPath(dir: string): string | null {
    return getLocalParent(dir);
  },

  async listDir(_ctx: TransferProviderContext, dir: string): Promise<ListDirResult> {
    // Windows 虚拟盘符根层在前端用空串表示，后端 LocalFS.ListDir 以 "/" 或 "\" 识别盘符根层。
    const raw = await ListDir(dir || "/");
    const entries: TransferEntry[] = (raw ?? []).map((item) => ({
      path: joinLocalPath(dir, item.name),
      name: item.name,
      isDir: item.isDir,
      size: item.size ?? 0,
      modTime: item.modTime ?? 0,
      extra: fileTypeLabel(item.name, item.isDir),
    }));
    return { entries };
  },

  async listSubdirs(ctx: TransferProviderContext, dir: string): Promise<TransferEntry[]> {
    const { entries } = await this.listDir(ctx, dir);
    return entries.filter((e) => e.isDir);
  },

  async getCapabilities(): Promise<TransferCapabilities> {
    const caps = await Capabilities();
    return {
      canCreateFile: true,
      canCreateFolder: true,
      canRename: true,
      canDelete: true,
      deleteIsTrash: true,
      canCopyPaste: true,
      canOpenDefault: true,
      canReveal: true,
      canEditRemote: false,
      canCopyLink: false,
      canPermissions: Boolean(caps?.permissions),
      canProperties: true,
    };
  },

  canWriteInDir(dir: string): boolean {
    return Boolean(dir);
  },

  isEntryMutable(entry: TransferEntry): boolean {
    return !WINDOWS_DRIVE_ROOT_RE.test(entry.path);
  },

  canShowProperties(entry: TransferEntry): boolean {
    return !WINDOWS_DRIVE_ROOT_RE.test(entry.path);
  },

  async mkdir(_ctx, dir, name) {
    const target = joinLocalPath(dir, name);
    await Mkdir(target);
    return target;
  },

  async createFile(_ctx, dir, name) {
    const target = joinLocalPath(dir, name);
    await CreateFile(target);
    return target;
  },

  async rename(_ctx, entry, newName) {
    const parent = getLocalParent(entry.path);
    const target = joinLocalPath(parent ?? "", newName);
    await Rename(entry.path, target);
    return target;
  },

  async deleteItems(_ctx, entries): Promise<DeleteItemResult[]> {
    // 本机删除一律走系统废纸篓，绝不回退为永久删除
    const results = await Trash(entries.map((e) => e.path));
    const nameByPath = new Map(entries.map((e) => [e.path, e.name]));
    return (results ?? []).map((r) => ({
      path: r.path,
      name: nameByPath.get(r.path) ?? r.path,
      error: r.error,
    }));
  },

  async statTargets(_ctx, targetPaths): Promise<TargetStatResult[]> {
    const stats = await StatTargets(targetPaths);
    return (stats ?? []).map((s) => ({
      path: s.path,
      exists: s.exists,
      isDir: s.isDir,
      size: s.size,
      modTime: s.modTime,
      keepBothPath: s.keepBothPath,
      error: s.error,
    }));
  },

  async pasteItems(_ctx, _targetDir, mode, items: PasteResolvedItem[]) {
    for (const { source, targetPath } of items) {
      if (mode === "copy") {
        await Copy(source.path, targetPath);
      } else {
        await Move(source.path, targetPath);
      }
    }
  },

  async openDefault(_ctx, entry) {
    await OpenDefault(entry.path);
  },

  async reveal(_ctx, entry) {
    await Reveal(entry.path);
  },

  async getProperties(_ctx, entry) {
    return Properties(entry.path);
  },

  async applyPermissions(_ctx, req) {
    await ApplyPermissions(localfs_svc.PermissionApplyRequest.createFrom(req));
  },
};
