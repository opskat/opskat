import { toast } from "sonner";
import type { TFunction } from "i18next";
import type { PendingWriteConflict } from "@/components/common/useWriteTargetSettler";
import type { FileConflictKind } from "@/components/common/FileConflictDialog";
import { errorMessage } from "@/lib/errorMessage";
import type { PasteResolvedItem, TransferEntry, TransferProviderContext, TransferSourceProvider } from "./providers";

export type WriteTargetSettleFn = (
  desired: string[],
  free: (string | null)[],
  conflicts: PendingWriteConflict[],
  kind: FileConflictKind
) => Promise<(string | null)[]>;

export interface ResolveWriteTargetsParams {
  entries: TransferEntry[];
  targetDir: string;
  dstProvider: TransferSourceProvider;
  dstCtx: TransferProviderContext;
  settle: WriteTargetSettleFn;
  t: TFunction;
  /** 同侧操作时允许将 src.path === targetPath 标记为 noOverwrite（禁止就地覆盖自身）。 */
  isSameSide: boolean;
  /** 剪切/同侧移动时跳过最终目标与源路径相同的项。 */
  skipUnchangedPath?: boolean;
}

/**
 * 写入目标前的统一同名检查与冲突决策：
 * - 先调用目标来源 provider.statTargets；检查本身失败则报错并跳过该项，绝不默认覆盖。
 * - 有同名项时通过 useWriteTargetSettler 弹冲突对话框（覆盖 / 跳过 / 保留两者）。
 * - 同侧粘贴、同侧拖拽移动、跨侧传输共用这一套逻辑。
 */
export async function resolveWriteTargets({
  entries,
  targetDir,
  dstProvider,
  dstCtx,
  settle,
  t,
  isSameSide,
  skipUnchangedPath = false,
}: ResolveWriteTargetsParams): Promise<PasteResolvedItem[]> {
  if (entries.length === 0) return [];
  const desiredPaths = entries.map((item) => dstProvider.joinPath(targetDir, item.name));

  let stats;
  try {
    stats = await dstProvider.statTargets(dstCtx, desiredPaths);
  } catch (err) {
    toast.error(errorMessage(err));
    return [];
  }

  const free: (string | null)[] = desiredPaths.map(() => null);
  const conflicts: PendingWriteConflict[] = [];

  stats.forEach((stat, index) => {
    const targetPath = desiredPaths[index];
    if (stat.error) {
      toast.error(t("fileConflict.checkFailed", { path: stat.path || targetPath, error: stat.error }));
      return;
    }
    if (!stat.exists) {
      free[index] = targetPath;
      return;
    }
    const srcItem = entries[index];
    const duplicateInPlace = isSameSide && srcItem.path === targetPath;
    conflicts.push({
      index,
      keepBoth: stat.keepBothPath || undefined,
      item: {
        targetPath: stat.path || targetPath,
        existing: { isDir: stat.isDir, size: stat.size, modTime: stat.modTime * 1000 },
        incoming: { isDir: srcItem.isDir, size: srcItem.size, modTime: srcItem.modTime * 1000 },
        keepBothName: stat.keepBothPath ? stat.keepBothPath.split(/[\\/]/).pop() : undefined,
        noOverwrite: duplicateInPlace,
      },
    });
  });

  const resolved = await settle(desiredPaths, free, conflicts, "transfer");
  const accepted: PasteResolvedItem[] = [];
  resolved.forEach((targetPath, idx) => {
    if (!targetPath) return;
    const srcItem = entries[idx];
    if (skipUnchangedPath && srcItem.path === targetPath) return;
    accepted.push({ source: srcItem, targetPath });
  });

  return accepted;
}
