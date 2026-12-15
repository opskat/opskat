import { HomeDir, ListDir } from "../../../../wailsjs/go/localfs/LocalFS";
import type { ListDirResult, TransferEntry, TransferProviderContext, TransferSourceProvider } from "./types";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:([\\/]|$)/;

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

  getParentPath(dir: string): string | null {
    if (!dir) return null;
    if (isWindowsStylePath(dir)) {
      const trimmed = dir.replace(/[\\/]+$/, "");
      // 盘符根（如 C:）的上一级是空串（Windows 盘符列表）
      if (/^[A-Za-z]:$/.test(trimmed)) return "";
      const sepIdx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
      if (sepIdx <= 2) return `${trimmed.slice(0, 2)}\\`;
      return trimmed.slice(0, sepIdx);
    }
    if (dir === "/") return null;
    const trimmed = dir.replace(/\/+$/, "");
    const idx = trimmed.lastIndexOf("/");
    return idx <= 0 ? "/" : trimmed.slice(0, idx);
  },

  async listDir(_ctx: TransferProviderContext, dir: string): Promise<ListDirResult> {
    const raw = await ListDir(dir);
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
};
