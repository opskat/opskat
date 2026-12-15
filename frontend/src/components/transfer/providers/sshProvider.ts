import {
  SFTPApplyPermissions,
  SFTPCreateFile,
  SFTPDelete,
  SFTPGetwd,
  SFTPListDir,
  SFTPMkdir,
  SFTPPaste,
  SFTPProperties,
  SFTPRename,
  SFTPStatTargets,
} from "../../../../wailsjs/go/ssh/SSH";
import { sftp_svc } from "../../../../wailsjs/go/models";
import {
  getParentPath as getPosixParent,
  getPathBaseName,
  normalizeRemotePath,
} from "@/components/terminal/file-manager/utils";
import { builtInEditorID, openExternalEdit } from "@/lib/externalEditApi";
import { openRemoteFileEditorTab } from "@/stores/tabStore";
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

/** Go os.ModeSymlink = 1 << (32 - 1 - 4) = 0x08000000 */
const GO_MODE_SYMLINK = 0x08000000;

export function formatUnixMode(mode: number, isDir: boolean): string {
  if (!mode) return "";
  const prefix = isDir ? "d" : (mode & GO_MODE_SYMLINK) !== 0 ? "l" : "-";
  const perms = [
    mode & 0o400 ? "r" : "-",
    mode & 0o200 ? "w" : "-",
    mode & 0o100 ? "x" : "-",
    mode & 0o040 ? "r" : "-",
    mode & 0o020 ? "w" : "-",
    mode & 0o010 ? "x" : "-",
    mode & 0o004 ? "r" : "-",
    mode & 0o002 ? "w" : "-",
    mode & 0o001 ? "x" : "-",
  ].join("");
  return `${prefix}${perms}`;
}

function joinPosix(dir: string, name: string): string {
  const clean = dir === "/" ? "" : dir.replace(/\/+$/, "");
  return `${clean}/${name}`;
}

function requireSession(ctx: TransferProviderContext): string {
  if (!ctx.sessionId) {
    throw new Error("SSH session is not connected");
  }
  return ctx.sessionId;
}

const SSH_CAPABILITIES: TransferCapabilities = {
  canCreateFile: true,
  canCreateFolder: true,
  canRename: true,
  canDelete: true,
  deleteIsTrash: false,
  permanentDeleteSingleKey: "transfer.confirm.deleteSSHSingle",
  permanentDeleteMultiKey: "transfer.confirm.deleteSSHDesc",
  canCopyPaste: true,
  canOpenDefault: false,
  canReveal: false,
  canEditRemote: true,
  canCopyLink: false,
  canPermissions: true,
  canProperties: true,
};

export const sshProvider: TransferSourceProvider = {
  kind: "ssh",
  extraColumnLabelKey: "transfer.columns.sshPerm",
  treeRootLabelKey: "transfer.tree.root",

  getRootPath(): string {
    return "/";
  },

  async getHomeDir(ctx: TransferProviderContext): Promise<string> {
    return SFTPGetwd(requireSession(ctx));
  },

  normalizePath(baseDir: string, input: string): string {
    return normalizeRemotePath(baseDir || "/", input);
  },

  joinPath(dir: string, name: string): string {
    return joinPosix(dir || "/", name);
  },

  getParentPath(dir: string): string | null {
    if (!dir || dir === "/") return null;
    return getPosixParent(dir);
  },

  async listDir(ctx: TransferProviderContext, dir: string): Promise<ListDirResult> {
    const sessionId = requireSession(ctx);
    const target = dir || "/";
    const raw = await SFTPListDir(sessionId, target);
    const entries: TransferEntry[] = (raw ?? []).map((item) => {
      const modeText = typeof item.mode === "number" ? formatUnixMode(item.mode, item.isDir) : "";
      return {
        path: joinPosix(target, item.name),
        name: item.name,
        isDir: item.isDir,
        size: item.size ?? 0,
        modTime: item.modTime ?? 0,
        extra: modeText,
      };
    });
    return { entries };
  },

  async listSubdirs(ctx: TransferProviderContext, dir: string): Promise<TransferEntry[]> {
    const { entries } = await this.listDir(ctx, dir);
    return entries.filter((e) => e.isDir);
  },

  async getCapabilities(): Promise<TransferCapabilities> {
    return SSH_CAPABILITIES;
  },

  canWriteInDir(): boolean {
    return true;
  },

  isEntryMutable(): boolean {
    return true;
  },

  canShowProperties(): boolean {
    return true;
  },

  async mkdir(ctx, dir, name) {
    const sessionId = requireSession(ctx);
    const target = joinPosix(dir || "/", name);
    await SFTPMkdir(sessionId, target);
    return target;
  },

  async createFile(ctx, dir, name) {
    const sessionId = requireSession(ctx);
    const target = joinPosix(dir || "/", name);
    await SFTPCreateFile(sessionId, target);
    return target;
  },

  async rename(ctx, entry, newName) {
    const sessionId = requireSession(ctx);
    const parent = getPosixParent(entry.path);
    const target = joinPosix(parent, newName);
    await SFTPRename(sessionId, entry.path, target);
    return target;
  },

  async deleteItems(ctx, entries): Promise<DeleteItemResult[]> {
    const sessionId = requireSession(ctx);
    const results: DeleteItemResult[] = [];
    for (const entry of entries) {
      try {
        await SFTPDelete(sessionId, entry.path, entry.isDir);
        results.push({ path: entry.path, name: entry.name });
      } catch (err) {
        results.push({ path: entry.path, name: entry.name, error: errorMessage(err) });
      }
    }
    return results;
  },

  async statTargets(ctx, targetPaths): Promise<TargetStatResult[]> {
    const sessionId = requireSession(ctx);
    const stats = await SFTPStatTargets(sessionId, targetPaths);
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

  async pasteItems(ctx, targetDir, mode, items: PasteResolvedItem[]) {
    const sessionId = requireSession(ctx);
    await SFTPPaste(
      sftp_svc.PasteRequest.createFrom({
        targetSessionId: sessionId,
        targetDir: targetDir || "/",
        mode,
        items: items.map(({ source, targetPath }) => ({
          sessionId,
          path: source.path,
          isDir: source.isDir,
          targetName: getPathBaseName(targetPath),
        })),
      })
    );
  },

  async editRemote(ctx, entry) {
    if (ctx.source.kind !== "ssh") {
      throw new Error("SSH source is required");
    }
    const sessionId = requireSession(ctx);
    const assetId = ctx.source.assetId;
    await openRemoteFileEditorTab({
      assetId,
      remotePath: entry.path,
      createSession: async () => {
        const session = await openExternalEdit({
          assetId,
          sessionId,
          remotePath: entry.path,
          editorId: builtInEditorID,
        });
        return { sessionId: session.id, assetName: session.assetName };
      },
    });
  },

  async getProperties(ctx, entry) {
    return SFTPProperties(requireSession(ctx), entry.path);
  },

  async applyPermissions(ctx, req) {
    await SFTPApplyPermissions(requireSession(ctx), sftp_svc.PermissionApplyRequest.createFrom(req));
  },
};
