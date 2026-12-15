import { SFTPGetwd, SFTPListDir } from "../../../../wailsjs/go/ssh/SSH";
import { getParentPath as getPosixParent, normalizeRemotePath } from "@/components/terminal/file-manager/utils";
import type { ListDirResult, TransferEntry, TransferProviderContext, TransferSourceProvider } from "./types";

function joinPosix(dir: string, name: string): string {
  const clean = dir === "/" ? "" : dir.replace(/\/+$/, "");
  return `${clean}/${name}`;
}

export const sshProvider: TransferSourceProvider = {
  kind: "ssh",
  extraColumnLabelKey: "transfer.columns.sshPerm",
  treeRootLabelKey: "transfer.tree.root",

  getRootPath(): string {
    return "/";
  },

  async getHomeDir(ctx: TransferProviderContext): Promise<string> {
    if (!ctx.sessionId) {
      throw new Error("SSH session is not connected");
    }
    return SFTPGetwd(ctx.sessionId);
  },

  normalizePath(baseDir: string, input: string): string {
    return normalizeRemotePath(baseDir || "/", input);
  },

  getParentPath(dir: string): string | null {
    if (!dir || dir === "/") return null;
    return getPosixParent(dir);
  },

  async listDir(ctx: TransferProviderContext, dir: string): Promise<ListDirResult> {
    if (!ctx.sessionId) {
      throw new Error("SSH session is not connected");
    }
    const target = dir || "/";
    const raw = await SFTPListDir(ctx.sessionId, target);
    const entries: TransferEntry[] = (raw ?? []).map((item) => {
      const mode = (item as { mode?: string }).mode;
      return {
        path: joinPosix(target, item.name),
        name: item.name,
        isDir: item.isDir,
        size: item.size ?? 0,
        modTime: item.modTime ?? 0,
        extra: mode ?? "",
      };
    });
    return { entries };
  },

  async listSubdirs(ctx: TransferProviderContext, dir: string): Promise<TransferEntry[]> {
    const { entries } = await this.listDir(ctx, dir);
    return entries.filter((e) => e.isDir);
  },
};
