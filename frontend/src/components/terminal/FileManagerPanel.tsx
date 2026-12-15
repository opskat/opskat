import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, FolderPlus, FolderUp, Upload } from "lucide-react";
import { toast } from "sonner";
import { notifyCopied } from "@/lib/notify";
import {
  Button,
  cn,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@opskat/ui";
import {
  SFTPCreateFile,
  SFTPDelete,
  SFTPGetwd,
  SFTPMkdir,
  SFTPPaste,
  SFTPRename,
  SFTPSelectUploadDir,
  SFTPSelectUploadFile,
} from "../../../wailsjs/go/ssh/SSH";
import { sftp_svc } from "../../../wailsjs/go/models";
import {
  builtInEditorID,
  getExternalEditSettings,
  openExternalEdit,
  type ExternalEditMergePrepareResult,
  type ExternalEditSession,
  type ExternalEditSettings,
} from "@/lib/externalEditApi";
import {
  buildExternalEditAttentionItems,
  isExternalEditClipboardResidueSession,
  resolveExternalEditorTarget,
  useExternalEditStore,
} from "@/stores/externalEditStore";
import { useShallow } from "zustand/shallow";
import { useAssetStore } from "@/stores/assetStore";
import { selectFolderTreeVisible, useSFTPStore } from "@/stores/sftpStore";
import { openTransferTab } from "@/stores/transferStore";
import { getAssetType } from "@/lib/assetTypes";
import { findEditorTabId, openRemoteFileEditorTab, openSettingsTab, useTabStore } from "@/stores/tabStore";
import { ExternalEditCompareWorkbench } from "./external-edit/CompareWorkbench";
import { ExternalEditMergeWorkbench } from "./external-edit/MergeWorkbench";
import { ExternalEditPendingDialog, type ExternalEditPendingItem } from "./external-edit/PendingDialog";
import { FileList } from "./file-manager/FileList";
import { FloatingMenu } from "./file-manager/FloatingMenu";
import { NameDialog } from "@/components/common/NameDialog";
import { PathToolbar, type DirectorySyncMenuMode } from "./file-manager/PathToolbar";
import { PermissionDialog } from "./file-manager/PermissionDialog";
import { PropertiesDialog } from "./file-manager/PropertiesDialog";
import { TransferSection } from "./file-manager/TransferSection";
import { type ClipboardState, type DeleteTarget, type CtxMenuState, type PermissionTarget } from "./file-manager/types";
import { useFileManagerDirectory } from "./file-manager/useFileManagerDirectory";
import { movableDraggedPaths, useSftpDragState } from "./file-manager/dragDrop";
import { rebaseCurrentPath, type PathChange } from "@/lib/sftpDirTree";
import { FileManagerSplit } from "./file-manager/FileManagerSplit";
import { FolderTree } from "./file-manager/FolderTree";
import { useNativeFileDrop } from "./file-manager/useNativeFileDrop";
import { useResizeHandle } from "./file-manager/useResizeHandle";
import { sftpEntrySide, useSFTPTargetResolver, type SFTPWriteTarget } from "./file-manager/useSFTPTargetResolver";
import { useTerminalDirectorySync } from "./file-manager/useTerminalDirectorySync";
import {
  canMovePathToDirectory,
  formatBytes,
  getParentPath,
  getPathBaseName,
  HANDLE_PX,
  isSideBySidePanel,
  joinRemotePath,
} from "./file-manager/utils";
import { errorMessage } from "@/lib/errorMessage";
import { pathBaseName } from "@/lib/pathBaseName";

interface FileManagerPanelProps {
  assetId?: number;
  tabId: string;
  sessionId: string;
  isActive?: boolean;
  isOpen: boolean;
  width: number;
  onWidthChange: (width: number) => void;
}

const EXTERNAL_EDIT_SAFE_ERROR_KEY = "externalEdit.error.safeActionFailed";
const EXTERNAL_EDIT_OVERSIZE_ERROR_KEY =
  "当前文件超过最大读取阈值，无法继续完整读取。请前往 设置 > External Edit 调整最大读取大小后再重试";

function isExternalEditOversizeError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("远程文件过大") ||
    message.includes("本地副本过大") ||
    message.includes("读取过程中超过大小上限") ||
    message.includes("无法完整读取")
  );
}

// 内置编辑器打不开时给出的原因：读取上限与文本/编码判定都在后端，这里只把它的结论
// 翻译成一句用户能据以行动的说明，不把带路径与字节数的原始错误抛到界面上。
function builtInOpenReasonKey(error: unknown): string {
  if (isExternalEditOversizeError(error)) return "externalEdit.builtIn.oversizeReason";
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("不是可编辑文本文件") || message.includes("编码暂不支持")) {
    return "externalEdit.builtIn.undecodableReason";
  }
  return "externalEdit.builtIn.openFailedReason";
}

let globalClipboard: ClipboardState | null = null;
const clipboardListeners = new Set<() => void>();
function setGlobalClipboard(next: ClipboardState | null) {
  globalClipboard = next;
  clipboardListeners.forEach((listener) => listener());
}
function useClipboardState() {
  const [clipboard, setClipboard] = useState(globalClipboard);
  useEffect(() => {
    const listener = () => setClipboard(globalClipboard);
    clipboardListeners.add(listener);
    return () => {
      clipboardListeners.delete(listener);
    };
  }, []);
  return clipboard;
}

export function FileManagerPanel({
  assetId,
  tabId,
  sessionId,
  isActive = true,
  isOpen,
  width,
  onWidthChange,
}: FileManagerPanelProps) {
  const { t } = useTranslation();
  const continueEditLabel = t("externalEdit.actions.continueEdit");
  // 面板拖宽时 width 要到松手才提交(拖动中只改 DOM,不重渲染面板),目录树的排列与开合却要在跨过
  // 阈值的那一刻就换:拖动中另记一份排列,它只在跨过阈值时变化,不会每帧重渲染整个面板。
  const [resizingSideBySide, setResizingSideBySide] = useState<boolean | null>(null);
  const sideBySide = resizingSideBySide ?? isSideBySidePanel(width);
  const {
    currentPath,
    currentPathRef,
    error,
    folderRows,
    loading,
    loadDir,
    pathInput,
    refreshTree,
    retryExpand,
    rows,
    selected,
    setError,
    setPathInput,
    setSelected,
    storedPath,
    toggleExpand,
    toggleFolderExpand,
  } = useFileManagerDirectory(tabId, sessionId, sideBySide);

  const {
    directoryFollowMode,
    navigateToPath,
    paneConnected,
    relocateFromRemovedPath,
    sessionSync,
    syncPanelFromTerminal,
    syncTerminalToPath,
    toggleFollowMode,
  } = useTerminalDirectorySync({ currentPathRef, loadDir, sessionId, tabId });

  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  // 右键命中行的绝对路径:树里同名条目可能分布在不同层,不能再由 currentPath 拼回去。
  const ctxEntryPathRef = useRef<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  // 同一个目录可能同时出现在列表与目录树里:记住从哪边发起,只在那一边出现输入框。
  const [rename, setRename] = useState<{ path: string; scope: "list" | "tree" } | null>(null);
  const renamePath = rename?.scope === "list" ? rename.path : null;
  const treeRenamePath = rename?.scope === "tree" ? rename.path : null;
  const [permissionTarget, setPermissionTarget] = useState<PermissionTarget | null>(null);
  const [propertiesTarget, setPropertiesTarget] = useState<PermissionTarget | null>(null);
  const [nameDialog, setNameDialog] = useState<null | "file" | "folder">(null);
  const clipboard = useClipboardState();
  const loadedRef = useRef(false);
  const lastSessionRef = useRef<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [mergePrepareErrors, setMergePrepareErrors] = useState<Record<string, string>>({});
  const [preparedMergeResult, setPreparedMergeResult] = useState<ExternalEditMergePrepareResult | null>(null);
  const [pendingDialogOpen, setPendingDialogOpen] = useState(false);
  const [activeSyncMode, setActiveSyncMode] = useState<DirectorySyncMenuMode>(null);
  const [builtInBlock, setBuiltInBlock] = useState<{ remotePath: string; reasonKey: string } | null>(null);
  const [externalEditorSettings, setExternalEditorSettings] = useState<ExternalEditSettings | null>(null);
  const editorSettingsReqRef = useRef(0);

  const folderTreeVisible = useSFTPStore(selectFolderTreeVisible(sideBySide));
  const toggleFolderTree = useSFTPStore((s) => s.toggleFolderTree);
  const startUploadFile = useSFTPStore((s) => s.startUploadFile);
  const startDownload = useSFTPStore((s) => s.startDownload);
  const startDownloadDir = useSFTPStore((s) => s.startDownloadDir);
  const tabTransfers = useSFTPStore(useShallow((s) => s.getTabTransfers(tabId)));
  const transferAsset = useAssetStore((s) => (assetId ? s.assets.find((a) => a.ID === assetId) : undefined));
  const canOpenTransfer = !!transferAsset && !!getAssetType(transferAsset.Type)?.transferSourceKind;
  const allExternalSessions = useExternalEditStore((s) => s.sessions);
  const pendingConflict = useExternalEditStore((s) => s.pendingConflict);
  const dismissCompare = useExternalEditStore((s) => s.dismissCompare);
  const dismissMerge = useExternalEditStore((s) => s.dismissMerge);
  const dismissErrorDetail = useExternalEditStore((s) => s.dismissErrorDetail);
  const compareResult = useExternalEditStore((s) => s.compareResult);
  const mergeResult = useExternalEditStore((s) => s.mergeResult);
  const selectedError = useExternalEditStore((s) => s.selectedError);
  const autoSavePhases = useExternalEditStore((s) => s.autoSavePhases);
  const openErrorDetail = useExternalEditStore((s) => s.openErrorDetail);
  const prepareMerge = useExternalEditStore((s) => s.prepareMerge);
  const resolveConflict = useExternalEditStore((s) => s.resolveConflict);
  const continuePendingSession = useExternalEditStore((s) => s.continuePendingSession);
  const savingSessionId = useExternalEditStore((s) => s.savingSessionId);
  const safePendingConflict = isExternalEditClipboardResidueSession(pendingConflict?.session) ? null : pendingConflict;
  const safeCompareResult = isExternalEditClipboardResidueSession(compareResult?.session) ? null : compareResult;
  const safeStoreMergeResult = isExternalEditClipboardResidueSession(mergeResult?.session) ? null : mergeResult;
  const safePreparedMergeResult = isExternalEditClipboardResidueSession(preparedMergeResult?.session)
    ? null
    : preparedMergeResult;
  const safeMergeResult = safeStoreMergeResult || safePreparedMergeResult;
  const safeSelectedError = isExternalEditClipboardResidueSession(selectedError) ? null : selectedError;

  const transferTarget = useMemo(() => ({ tabId, sessionId }), [tabId, sessionId]);
  const attentionItems = useMemo(
    () => buildExternalEditAttentionItems(allExternalSessions).filter((entry) => entry.session.assetId === assetId),
    [allExternalSessions, assetId]
  );
  const pendingItems = useMemo(() => {
    const items: ExternalEditPendingItem[] = [...attentionItems];
    const pendingSession = safePendingConflict?.session;
    if (pendingSession && pendingSession.assetId === assetId) {
      const runtimeType =
        safePendingConflict?.status === "remote_missing"
          ? "remote_missing"
          : safePendingConflict?.status === "conflict_remote_changed"
            ? "conflict"
            : null;
      if (!runtimeType) {
        return items.filter((item) => !isExternalEditClipboardResidueSession(item.session));
      }
      const decisionType = runtimeType === "remote_missing" ? undefined : runtimeType;
      const exists = items.some((item) => item.session.id === pendingSession.id && item.type === runtimeType);
      if (!exists) {
        items.unshift({
          id: `${runtimeType}:${pendingSession.id}`,
          type: runtimeType,
          session: pendingSession,
          decisionType,
          sourceType: "runtime",
        });
      }
    }
    return items.filter((item) => !isExternalEditClipboardResidueSession(item.session));
  }, [assetId, attentionItems, safePendingConflict]);
  // 树上任意可见行都可能被选中/右键,因此按行建索引,而不只是根这一层。
  const entryByPath = useMemo(() => {
    const map = new Map<string, sftp_svc.FileEntry>();
    for (const row of rows) if (row.entry) map.set(row.path, row.entry);
    // 目录树上的目录同样可以被右键/重命名/删除。
    for (const row of folderRows) if (row.entry && !map.has(row.path)) map.set(row.path, row.entry);
    return map;
  }, [folderRows, rows]);
  // 上下排列时列表标题里的数量:只数当前目录这一层,不含列表里就地展开的子层。
  const currentLayerCounts = useMemo(() => {
    let files = 0;
    let dirs = 0;
    for (const row of rows) {
      if (row.depth !== 0 || !row.entry) continue;
      if (row.entry.isDir) dirs += 1;
      else files += 1;
    }
    return { files, dirs };
  }, [rows]);
  const selectedEntries = useMemo(
    () => selected.map((path) => entryByPath.get(path)).filter(Boolean) as sftp_svc.FileEntry[],
    [entryByPath, selected]
  );
  const clipboardCutPaths = useMemo(() => {
    if (clipboard?.mode !== "cut") return new Set<string>();
    return new Set(clipboard.items.filter((item) => item.sessionId === sessionId).map((item) => item.path));
  }, [clipboard, sessionId]);

  const { resolveTargets, conflictDialog } = useSFTPTargetResolver(sessionId);
  const { draggedPathsRef, dropTarget, setDropTarget } = useSftpDragState();

  const uploadLocalPaths = useCallback(
    async (localPaths: string[], remoteDir: string) => {
      const destinations = await resolveTargets(
        localPaths.map((localPath) => ({
          targetPath: joinRemotePath(remoteDir, pathBaseName(localPath)),
          localPath,
        }))
      );
      destinations.forEach((destination, index) => {
        if (!destination) return;
        startUploadFile(transferTarget, localPaths[index], destination).catch((e) => toast.error(errorMessage(e)));
      });
    },
    [resolveTargets, startUploadFile, transferTarget]
  );

  const pickAndUpload = useCallback(
    async (kind: "file" | "dir") => {
      try {
        const localPath = kind === "file" ? await SFTPSelectUploadFile() : await SFTPSelectUploadDir();
        if (!localPath) return;
        await uploadLocalPaths([localPath], currentPathRef.current);
      } catch (e) {
        toast.error(errorMessage(e));
      }
    },
    [currentPathRef, uploadLocalPaths]
  );

  const isDragOver = useNativeFileDrop({
    currentPathRef,
    isActive,
    isOpen,
    panelRef,
    uploadLocalPaths,
  });
  const handleLiveWidth = useCallback(
    (liveWidth: number | null) => setResizingSideBySide(liveWidth === null ? null : isSideBySidePanel(liveWidth)),
    []
  );
  const { handleResizeStart, isResizing, outerRef } = useResizeHandle({
    onWidthChange,
    onLiveWidth: handleLiveWidth,
    panelRef,
    width,
  });

  useEffect(() => {
    if (!sessionId) return;
    if (lastSessionRef.current !== sessionId) {
      lastSessionRef.current = sessionId;
      loadedRef.current = false;
    }
    if (!isOpen || loadedRef.current) return;
    loadedRef.current = true;
    if (directoryFollowMode === "always" || activeSyncMode === "panel-from-terminal") {
      void syncPanelFromTerminal();
      return;
    }
    if (storedPath) {
      void loadDir(storedPath);
      return;
    }
    SFTPGetwd(sessionId)
      .then((home) => loadDir(home || "/"))
      .catch(() => loadDir("/"));
  }, [sessionId, isOpen, directoryFollowMode, activeSyncMode, storedPath, loadDir, syncPanelFromTerminal]);

  useEffect(() => {
    if (!isOpen || directoryFollowMode !== "always") return;
    if (!sessionSync?.cwdKnown || !sessionSync.cwd) return;
    if (sessionSync.cwd === currentPath) return;
    void loadDir(sessionSync.cwd);
  }, [currentPath, directoryFollowMode, isOpen, loadDir, sessionSync?.cwd, sessionSync?.cwdKnown]);

  // 这里的 pending 对话框会 portal 到 body,不受编辑器 tab 覆盖住面板的影响,弹错了就是
  // 一次盖住真正呈现界面的模态劫持。只有这次冲突确实会在本面板的 pendingItems 里成为一条,
  // 才由本面板弹;否则弹出来的是一个空对话框。不该弹的三种情况:
  //   - 它根本没带会话: 会话在保存在途时被移除时 markSessionState 返回 nil
  //     (session.go:797-804,markRemoteMissingConflict 即如此),pendingItems 按 session
  //     建项,没有会话就没有条目 —— 发起这次保存的界面已经拿着 SaveResult 自己呈现了;
  //   - 它属于别的资产: pendingConflict 是全局的一份,而每个终端 tab 都常驻一个文件面板
  //     (MainPanel.tsx 只隐藏不卸载),pendingItems 又按 assetId 过滤,不挡就是每开一个终端
  //     tab 就多弹一个空对话框;
  //   - 它归属一个开着的内置编辑器 tab: 那个 tab 自己就是冲突界面(顶部横幅 + 合并/差异/
  //     重读/覆盖),面板弹的是另一套动作。
  const conflictOwningSession = safePendingConflict?.session;
  const conflictPresentedByPanel = useTabStore((s) =>
    conflictOwningSession && conflictOwningSession.assetId === assetId
      ? findEditorTabId(s.tabs, conflictOwningSession.assetId, conflictOwningSession.remotePath) === null
      : false
  );

  // safePendingConflict 变化(含首次挂载)时弹出 pending 对话框:渲染期对比上次值,替代 effect 里的同步 setState
  const [prevPendingConflict, setPrevPendingConflict] = useState<typeof safePendingConflict | undefined>(undefined);
  if (safePendingConflict !== prevPendingConflict) {
    setPrevPendingConflict(safePendingConflict);
    if (safePendingConflict && conflictPresentedByPanel) {
      setPendingDialogOpen(true);
    }
  }

  const doneUploadCount = tabTransfers.filter(
    (transfer) => transfer.status === "done" && transfer.direction === "upload"
  ).length;
  const prevDoneCount = useRef(0);
  useEffect(() => {
    if (doneUploadCount > prevDoneCount.current) void refreshTree();
    prevDoneCount.current = doneUploadCount;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneUploadCount]);

  useEffect(() => {
    const handler = (event: Event) => {
      const path = (event as CustomEvent<{ path: string }>).detail?.path;
      if (path) setRename({ path, scope: "list" });
    };
    window.addEventListener("sftp:rename-request", handler);
    return () => window.removeEventListener("sftp:rename-request", handler);
  }, []);

  const selectedItems = useCallback(() => {
    const paths = selected.length ? selected : [];
    return paths
      .map((path) => {
        const entry = entryByPath.get(path);
        if (!entry) return null;
        return { sessionId, path, name: entry.name, isDir: entry.isDir, size: entry.size, modTime: entry.modTime };
      })
      .filter(Boolean) as ClipboardState["items"];
  }, [entryByPath, selected, sessionId]);

  const copyOrCut = useCallback(
    (mode: "copy" | "cut", paths?: string[]) => {
      const sourcePaths = paths ?? selected;
      const items = sourcePaths
        .map((path) => {
          const entry = entryByPath.get(path);
          if (!entry) return null;
          return { sessionId, path, name: entry.name, isDir: entry.isDir, size: entry.size, modTime: entry.modTime };
        })
        .filter(Boolean) as ClipboardState["items"];
      if (!items.length) return;
      setGlobalClipboard({ mode, items });
    },
    [entryByPath, selected, sessionId]
  );

  const copyFilePaths = useCallback(
    (paths: string[]) => {
      if (!paths.length) return;
      void navigator.clipboard
        .writeText(paths.join("\n"))
        .then(() => notifyCopied(t("sftp.filePathCopied")))
        .catch((e) => toast.error(errorMessage(e)));
    },
    [t]
  );

  // 删除、重命名或移走之后:当前目录(或其祖先)被动到了,就换到仍然存在的目录,否则原地刷新。
  const settleAfterPathChanges = useCallback(
    async (changes: PathChange[]) => {
      const removedPaths = changes.map((change) => change.from);
      const next = rebaseCurrentPath(currentPathRef.current, changes);
      if (next === null) {
        await refreshTree({ removedPaths });
        return;
      }
      await relocateFromRemovedPath(next, (nextPath) => refreshTree({ nextPath, removedPaths }));
    },
    [currentPathRef, refreshTree, relocateFromRemovedPath]
  );

  /** 粘贴到 targetDir;不传时是当前目录(目录树行的菜单传入那一行的目录)。 */
  const paste = useCallback(
    async (targetDir: string = currentPathRef.current) => {
      if (!clipboard?.items.length) return;
      // 剪切到它本来所在的目录是空操作，不做同名检查。
      const items = clipboard.items.filter(
        (item) => !(clipboard.mode === "cut" && item.sessionId === sessionId && getParentPath(item.path) === targetDir)
      );
      if (!items.length) return;
      const destinations = await resolveTargets(
        items.map((item): SFTPWriteTarget => {
          const targetPath = joinRemotePath(targetDir, item.name);
          return {
            targetPath,
            incoming: sftpEntrySide(item),
            duplicateInPlace: clipboard.mode === "copy" && item.sessionId === sessionId && item.path === targetPath,
          };
        })
      );
      const pasteItems = items.flatMap((item, index) => {
        const destination = destinations[index];
        if (!destination) return [];
        return [
          new sftp_svc.PasteItem({
            sessionId: item.sessionId,
            path: item.path,
            isDir: item.isDir,
            targetName: getPathBaseName(destination),
          }),
        ];
      });
      if (!pasteItems.length) return;
      try {
        await SFTPPaste(
          new sftp_svc.PasteRequest({
            targetSessionId: sessionId,
            targetDir,
            mode: clipboard.mode,
            items: pasteItems,
          })
        );
        if (clipboard.mode === "cut") setGlobalClipboard(null);
        // 剪切走的若是当前目录或其祖先(只有目录树能这样动它们),面板退回最近仍存在的祖先。
        const movedAway: PathChange[] =
          clipboard.mode === "cut"
            ? pasteItems.filter((item) => item.sessionId === sessionId).map((item) => ({ from: item.path, to: null }))
            : [];
        await settleAfterPathChanges(movedAway);
      } catch (e) {
        toast.error(errorMessage(e));
      }
    },
    [clipboard, currentPathRef, resolveTargets, sessionId, settleAfterPathChanges]
  );

  const goUp = useCallback(() => {
    if (currentPath === "/") return;
    void navigateToPath(getParentPath(currentPath));
  }, [currentPath, navigateToPath]);

  const goHome = useCallback(() => {
    SFTPGetwd(sessionId)
      .then((home) => navigateToPath(home || "/"))
      .catch(() => navigateToPath("/"));
  }, [navigateToPath, sessionId]);

  const handleSyncPanelFromTerminal = useCallback(async () => {
    const synced = await syncPanelFromTerminal();
    if (synced) setActiveSyncMode("panel-from-terminal");
  }, [syncPanelFromTerminal]);

  const handleSyncTerminalToCurrentPath = useCallback(async () => {
    const synced = await syncTerminalToPath(currentPathRef.current);
    if (synced) setActiveSyncMode("terminal-from-panel");
  }, [currentPathRef, syncTerminalToPath]);

  const handleFollowToggle = useCallback(async () => {
    await toggleFollowMode();
    setActiveSyncMode((current) => (directoryFollowMode === "always" ? null : current));
  }, [directoryFollowMode, toggleFollowMode]);

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    // 逐项删除:中途失败时已删掉的那些照样要反映出来(包括当前目录被删的情形)。
    const deleted: PathChange[] = [];
    try {
      for (const item of deleteTarget.paths) {
        await SFTPDelete(sessionId, item.path, item.isDir);
        deleted.push({ from: item.path, to: null });
      }
      await settleAfterPathChanges(deleted);
    } catch (e) {
      if (deleted.length) await settleAfterPathChanges(deleted);
      setError(errorMessage(e));
    } finally {
      setDeleteTarget(null);
    }
  }, [deleteTarget, sessionId, setError, settleAfterPathChanges]);

  const canExternalEdit = useCallback((entry: sftp_svc.FileEntry) => !entry.isDir, []);

  const handleOpenExternalEdit = useCallback(
    async (remotePath: string, editorId?: string) => {
      // 兼容旧调用方：只有终端页真正绑定资产后才允许进入外部编辑链路，
      // 这样可以让历史测试和非终端场景继续复用组件，而不需要把 assetId 适配带回测试侧。
      if (!assetId) {
        return;
      }
      try {
        await openExternalEdit({
          assetId,
          sessionId,
          remotePath,
          editorId,
        });
      } catch (error) {
        setError(isExternalEditOversizeError(error) ? EXTERNAL_EDIT_OVERSIZE_ERROR_KEY : errorMessage(error));
      }
    },
    [assetId, sessionId, setError]
  );

  const loadEditorSettings = useCallback(
    async (options: { surfaceMode?: "panel" | "toast" } = {}) => {
      const reqId = ++editorSettingsReqRef.current;
      try {
        const data = await getExternalEditSettings();
        if (reqId === editorSettingsReqRef.current) {
          setExternalEditorSettings(data);
        }
        return data;
      } catch (error) {
        if (options.surfaceMode === "toast") {
          toast.error(errorMessage(error));
        } else {
          setError(t(EXTERNAL_EDIT_SAFE_ERROR_KEY));
        }
        return null;
      }
    },
    [setError, t]
  );

  const availableExternalEditors = useMemo(
    () => (externalEditorSettings?.editors || []).filter((editor) => editor.available && editor.id !== builtInEditorID),
    [externalEditorSettings]
  );

  // 内置编辑器：同一资产同一路径已经有 tab 时只聚焦、不再新建会话；
  // 超限或不可解码时不进入编辑器，改在入口给出原因与出路。
  const handleOpenBuiltInEditor = useCallback(
    async (remotePath: string) => {
      if (!assetId) {
        return;
      }
      try {
        await openRemoteFileEditorTab({
          assetId,
          remotePath,
          createSession: async () => {
            const session = await openExternalEdit({ assetId, sessionId, remotePath, editorId: builtInEditorID });
            return { sessionId: session.id, assetName: session.assetName };
          },
        });
      } catch (error) {
        setBuiltInBlock({ remotePath, reasonKey: builtInOpenReasonKey(error) });
      }
    },
    [assetId, sessionId]
  );

  // 「用外部编辑器打开」始终拉起外部编辑器，编辑器的挑选与内置编辑器 tab 共用同一条规则。
  const handleOpenWithExternalEditor = useCallback(
    async (remotePath: string) => {
      if (!assetId) {
        return;
      }
      const settings = await loadEditorSettings();
      if (!settings) return;
      const target = resolveExternalEditorTarget(settings);
      if (!target) {
        setError(t("externalEdit.builtIn.noExternalEditor"));
        return;
      }
      await handleOpenExternalEdit(remotePath, target.editorId);
    },
    [assetId, handleOpenExternalEdit, loadEditorSettings, setError, t]
  );

  // 双击按「默认编辑器」设置分流：内置编辑器开应用内的编辑器 tab，外部编辑器行为不变。
  const handleOpenByDefaultEditor = useCallback(
    async (remotePath: string) => {
      if (!assetId) {
        return;
      }
      const settings = await loadEditorSettings();
      if (!settings) return;
      if (settings.defaultEditorId === builtInEditorID) {
        await handleOpenBuiltInEditor(remotePath);
        return;
      }
      await handleOpenExternalEdit(remotePath);
    },
    [assetId, handleOpenBuiltInEditor, handleOpenExternalEdit, loadEditorSettings]
  );

  const handlePrepareMerge = useCallback(
    async (session: ExternalEditSession) => {
      setMergePrepareErrors((current) => {
        const { [session.id]: _ignored, ...rest } = current;
        return rest;
      });
      try {
        const result = await prepareMerge(session.id);
        const acceptedResult = useExternalEditStore.getState().mergeResult;
        setPreparedMergeResult(
          acceptedResult?.primaryDraftSessionId === result.primaryDraftSessionId ? acceptedResult : null
        );
        return true;
      } catch {
        const safeMessage = t(EXTERNAL_EDIT_SAFE_ERROR_KEY);
        setError(safeMessage);
        setMergePrepareErrors((current) => ({ ...current, [session.id]: safeMessage }));
        return false;
      }
    },
    [prepareMerge, setError, t]
  );

  const handlePendingMerge = useCallback(
    async (session: ExternalEditSession) => {
      const opened = await handlePrepareMerge(session);
      if (opened) {
        setPendingDialogOpen(false);
      }
    },
    [handlePrepareMerge]
  );

  const handlePendingAcceptRemote = useCallback(
    async (session: ExternalEditSession) => {
      try {
        await resolveConflict(session.id, "reread");
      } catch {
        setError(t(EXTERNAL_EDIT_SAFE_ERROR_KEY));
      }
    },
    [resolveConflict, setError, t]
  );

  const handlePendingOverwrite = useCallback(
    async (session: ExternalEditSession) => {
      try {
        await resolveConflict(session.id, session.state === "remote_missing" ? "recreate" : "overwrite");
      } catch {
        setError(t(EXTERNAL_EDIT_SAFE_ERROR_KEY));
      }
    },
    [resolveConflict, setError, t]
  );

  const handlePendingContinueEdit = useCallback(
    async (session: ExternalEditSession, sourceType?: "runtime" | "recovery") => {
      try {
        await continuePendingSession(session.id, sourceType);
        setPendingDialogOpen((open) => {
          if (!open) return open;
          const latestSessions = useExternalEditStore.getState().sessions;
          const latestPendingConflict = useExternalEditStore.getState().pendingConflict;
          const latestAttentionItems = buildExternalEditAttentionItems(latestSessions).filter(
            (entry) => entry.session.assetId === assetId
          );
          const latestPendingSession = latestPendingConflict?.session;
          const latestRuntimeType =
            latestPendingConflict?.status === "remote_missing"
              ? "remote_missing"
              : latestPendingConflict?.status === "conflict_remote_changed"
                ? "conflict"
                : null;
          const hasRuntimeItem =
            !!latestPendingSession &&
            latestPendingSession.assetId === assetId &&
            latestRuntimeType !== null &&
            !latestAttentionItems.some(
              (item) => item.session.id === latestPendingSession.id && item.type === latestRuntimeType
            );
          return latestAttentionItems.length > 0 || hasRuntimeItem;
        });
      } catch {
        setError(t(EXTERNAL_EDIT_SAFE_ERROR_KEY));
      }
    },
    [assetId, continuePendingSession, setError, t]
  );

  const startRename = useCallback(
    (path?: string, scope: "list" | "tree" = "list") => {
      const targetPath = path ?? selected[0];
      if (targetPath) setRename({ path: targetPath, scope });
    },
    [selected]
  );

  const commitRename = useCallback(
    async (oldPath: string, nextName: string) => {
      const entry = entryByPath.get(oldPath);
      if (!entry || nextName === entry.name) {
        setRename(null);
        return;
      }
      const [destination] = await resolveTargets(
        [
          {
            targetPath: joinRemotePath(getParentPath(oldPath), nextName),
            incoming: sftpEntrySide(entry),
          },
        ],
        "rename"
      );
      if (!destination) return;
      try {
        await SFTPRename(sessionId, oldPath, destination);
        setRename(null);
        await settleAfterPathChanges([{ from: oldPath, to: destination }]);
      } catch (e) {
        toast.error(errorMessage(e));
      }
    },
    [entryByPath, resolveTargets, sessionId, settleAfterPathChanges]
  );

  const moveEntriesToDirectory = useCallback(
    async (sourcePaths: string[], targetDirPath: string) => {
      const moves = sourcePaths
        .filter((path) => canMovePathToDirectory(path, targetDirPath))
        .map((path) => {
          const entry = entryByPath.get(path);
          const name = entry?.name || getPathBaseName(path);
          if (!name) return null;
          return {
            from: path,
            to: joinRemotePath(targetDirPath, name),
            entry,
          };
        })
        .filter((item): item is NonNullable<typeof item> => !!item && item.from !== item.to);

      if (!moves.length) return;

      const destinations = await resolveTargets(
        moves.map(({ to, entry }) => ({
          targetPath: to,
          incoming: entry ? sftpEntrySide(entry) : {},
        }))
      );
      const accepted = moves.flatMap((move, index) => {
        const destination = destinations[index];
        return destination ? [{ from: move.from, to: destination }] : [];
      });
      if (!accepted.length) return;

      try {
        for (const move of accepted) {
          await SFTPRename(sessionId, move.from, move.to);
        }
        setSelected([]);
        await settleAfterPathChanges(accepted);
      } catch (e) {
        toast.error(errorMessage(e));
      }
    },
    [entryByPath, resolveTargets, sessionId, setSelected, settleAfterPathChanges]
  );

  // 目录树行上的 HTML5 拖放(指针拖动由列表自己命中,见 FileList 的 getPointerDropTarget)。
  const handleTreeDragOver = useCallback(
    (event: React.DragEvent, dirPath: string) => {
      const movable = movableDraggedPaths(event, draggedPathsRef.current, dirPath);
      if (!movable.length) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropTarget({ path: dirPath, count: movable.length });
    },
    [draggedPathsRef, setDropTarget]
  );
  const handleTreeDragLeave = useCallback(
    (event: React.DragEvent, dirPath: string) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      if (dropTarget?.path === dirPath) setDropTarget(null);
    },
    [dropTarget, setDropTarget]
  );
  const handleTreeDrop = useCallback(
    (event: React.DragEvent, dirPath: string) => {
      const movable = movableDraggedPaths(event, draggedPathsRef.current, dirPath);
      if (!movable.length) return;
      event.preventDefault();
      event.stopPropagation();
      draggedPathsRef.current = [];
      setDropTarget(null);
      void moveEntriesToDirectory(movable, dirPath);
    },
    [draggedPathsRef, moveEntriesToDirectory, setDropTarget]
  );

  const openPermission = useCallback(
    (path: string) => {
      const entry = entryByPath.get(path);
      if (entry) setPermissionTarget({ entry, path });
    },
    [entryByPath]
  );

  const openProperties = useCallback(
    (path: string) => {
      const entry = entryByPath.get(path);
      if (entry) setPropertiesTarget({ entry, path });
    },
    [entryByPath]
  );

  const handleCtxAction = useCallback(
    (action: string) => {
      if (!ctxMenu) return;
      const entry = ctxMenu.entry;
      const fromTree = ctxMenu.scope === "tree";
      const targetPath = entry ? ctxEntryPathRef.current : selected[0];
      const multiPaths = !fromTree && selected.length > 1 ? selected : targetPath ? [targetPath] : [];
      setCtxMenu(null);
      switch (action) {
        case "open":
          if (entry?.isDir && targetPath) void navigateToPath(targetPath);
          break;
        case "openTerminal":
          if (entry?.isDir && targetPath) void syncTerminalToPath(targetPath);
          break;
        case "download":
          if (entry && targetPath) startDownload(transferTarget, targetPath);
          break;
        case "edit":
          if (entry && targetPath) {
            void handleOpenBuiltInEditor(targetPath);
          }
          break;
        case "externalEdit":
          if (entry && targetPath) {
            void handleOpenWithExternalEditor(targetPath);
          }
          break;
        case "downloadDir":
          if (entry && targetPath) startDownloadDir(transferTarget, targetPath);
          break;
        case "downloadSelected":
          selectedItems().forEach((item) =>
            item.isDir ? startDownloadDir(transferTarget, item.path) : startDownload(transferTarget, item.path)
          );
          break;
        case "cut":
        case "cutSelected":
          copyOrCut("cut", multiPaths);
          break;
        case "copy":
        case "copySelected":
          copyOrCut("copy", multiPaths);
          break;
        case "copyFilePath":
          if (targetPath) copyFilePaths([targetPath]);
          break;
        case "copySelectedFilePaths":
          copyFilePaths(multiPaths);
          break;
        case "paste":
          void paste(fromTree && targetPath ? targetPath : undefined);
          break;
        case "copyCurrentPath":
          void navigator.clipboard
            .writeText(currentPathRef.current)
            .then(() => notifyCopied(t("sftp.currentPathCopied")))
            .catch((e) => toast.error(errorMessage(e)));
          break;
        case "rename":
          if (targetPath) startRename(targetPath, fromTree ? "tree" : "list");
          break;
        case "permission":
          if (targetPath) openPermission(targetPath);
          break;
        case "properties":
          if (targetPath) openProperties(targetPath);
          break;
        case "upload":
          void pickAndUpload("file");
          break;
        case "uploadDir":
          void pickAndUpload("dir");
          break;
        case "newFile":
          setNameDialog("file");
          break;
        case "newFolder":
          setNameDialog("folder");
          break;
        case "delete":
        case "deleteSelected":
          setDeleteTarget({
            paths: multiPaths
              .map((path) => {
                const item = entryByPath.get(path);
                return item ? { path, name: item.name, isDir: item.isDir } : null;
              })
              .filter(Boolean) as DeleteTarget["paths"],
          });
          break;
        case "refresh":
          void refreshTree();
          break;
        case "openTransfer":
          if (transferAsset) {
            openTransferTab({
              assetId: transferAsset.ID,
              assetName: transferAsset.Name,
              assetType: transferAsset.Type,
              dir: currentPathRef.current,
            });
          }
          break;
      }
    },
    [
      ctxMenu,
      currentPathRef,
      transferAsset,
      copyFilePaths,
      copyOrCut,
      entryByPath,
      handleOpenBuiltInEditor,
      handleOpenWithExternalEditor,
      navigateToPath,
      openPermission,
      openProperties,
      paste,
      pickAndUpload,
      refreshTree,
      selected,
      selectedItems,
      startDownload,
      startDownloadDir,
      startRename,
      syncTerminalToPath,
      t,
      transferTarget,
    ]
  );

  const handleCtxOpenWithEditor = useCallback(
    (editorId: string) => {
      if (!ctxMenu) return;
      const entry = ctxMenu.entry;
      const targetPath = entry ? ctxEntryPathRef.current : selected[0];
      setCtxMenu(null);
      if (entry && targetPath) {
        void handleOpenExternalEdit(targetPath, editorId);
      }
    },
    [ctxMenu, handleOpenExternalEdit, selected]
  );

  const submitNewName = async (name: string) => {
    try {
      const path = joinRemotePath(currentPathRef.current, name);
      if (nameDialog === "file") await SFTPCreateFile(sessionId, path);
      if (nameDialog === "folder") await SFTPMkdir(sessionId, path);
      setNameDialog(null);
      await refreshTree();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const handleKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const editable = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable;
      if (editable) return;
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === "c") {
        e.preventDefault();
        copyOrCut("copy");
      } else if ((e.ctrlKey || e.metaKey) && key === "x") {
        e.preventDefault();
        copyOrCut("cut");
      } else if ((e.ctrlKey || e.metaKey) && key === "v") {
        e.preventDefault();
        void paste();
      } else if (e.key === "F2") {
        e.preventDefault();
        startRename();
      } else if (e.key === "Delete" && selected.length) {
        e.preventDefault();
        setDeleteTarget({
          paths: selected
            .map((path) => {
              const item = entryByPath.get(path);
              return item ? { path, name: item.name, isDir: item.isDir } : null;
            })
            .filter(Boolean) as DeleteTarget["paths"],
        });
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [copyOrCut, entryByPath, isActive, isOpen, paste, selected, startRename]);

  const totalWidth = width + HANDLE_PX;
  const selectedTotalSize = selectedEntries.reduce((sum, entry) => sum + (entry.isDir ? 0 : entry.size), 0);

  return (
    <>
      <div
        ref={outerRef}
        className="shrink-0 overflow-hidden transition-[width] duration-200 ease-out"
        style={{ width: isOpen ? totalWidth : 0, pointerEvents: isOpen ? "auto" : "none" }}
      >
        <div className="flex h-full" style={{ minWidth: totalWidth }}>
          <div
            className={cn(
              "w-1 cursor-col-resize hover:bg-primary/20 transition-colors shrink-0",
              isResizing && "bg-primary/30"
            )}
            onMouseDown={handleResizeStart}
          />
          <div
            ref={panelRef}
            className="flex flex-col border-l bg-background relative overflow-hidden"
            style={{ width, "--wails-drop-target": isOpen ? "drop" : undefined } as CSSProperties}
          >
            {isDragOver && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-primary/5 border-2 border-dashed border-primary/30 rounded animate-in fade-in-0 duration-150">
                <div className="flex flex-col items-center gap-1 text-primary/60">
                  <Upload className="h-5 w-5" />
                  <span className="text-xs">{t("sftp.dropToUpload")}</span>
                </div>
              </div>
            )}
            <PathToolbar
              activeSyncMode={activeSyncMode}
              currentPath={currentPath}
              directoryFollowMode={directoryFollowMode}
              folderTreeVisible={folderTreeVisible}
              onFollowToggle={() => void handleFollowToggle()}
              onGoHome={goHome}
              onGoUp={goUp}
              onPathInputChange={setPathInput}
              onPathSubmit={(nextPath) => void navigateToPath(nextPath)}
              onRefresh={() => void refreshTree()}
              onSyncPanelFromTerminal={() => void handleSyncPanelFromTerminal()}
              onSyncTerminalToPath={() => void handleSyncTerminalToCurrentPath()}
              onToggleFolderTree={() => toggleFolderTree(sideBySide)}
              paneConnected={paneConnected}
              pathInput={pathInput}
            />

            {pendingItems.length > 0 && (
              <div className="border-b bg-warning/5 px-3 py-2">
                <Button
                  className="w-full justify-between"
                  data-testid="external-edit-pending-entry"
                  size="sm"
                  variant="outline"
                  onClick={() => setPendingDialogOpen(true)}
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-warning" />
                    {t("externalEdit.pending.entry")}
                  </span>
                  <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs text-warning">
                    {pendingItems.length}
                  </span>
                </Button>
              </div>
            )}

            <FileManagerSplit
              panelWidth={width}
              sideBySide={sideBySide}
              caption={
                <div
                  className="shrink-0 truncate px-2 py-1 text-[11px] font-medium text-muted-foreground"
                  data-testid="sftp-list-caption"
                >
                  {t("sftp.folderTree.caption", {
                    name: getPathBaseName(currentPath) || currentPath,
                    files: currentLayerCounts.files,
                    dirs: currentLayerCounts.dirs,
                  })}
                </div>
              }
              tree={
                <FolderTree
                  className="flex-1"
                  rows={folderRows}
                  currentPath={currentPath}
                  onNavigate={(path) => void navigateToPath(path)}
                  onToggle={toggleFolderExpand}
                  onRetry={retryExpand}
                  dropTargetPath={dropTarget?.path ?? null}
                  onDirDragOver={handleTreeDragOver}
                  onDirDragLeave={handleTreeDragLeave}
                  onDirDrop={handleTreeDrop}
                  onDirContextMenu={(x, y, path, entry) => {
                    ctxEntryPathRef.current = path;
                    setCtxMenu({ x, y, entry, selectedEntries: [], scope: "tree" });
                  }}
                  renamingPath={treeRenamePath}
                  onRenameCommit={commitRename}
                  onRenameCancel={() => setRename(null)}
                />
              }
              list={
                <FileList
                  canExternalEdit={canExternalEdit}
                  clipboardCutPaths={clipboardCutPaths}
                  currentPath={currentPath}
                  error={error}
                  loading={loading}
                  onExternalOpen={handleOpenByDefaultEditor}
                  onGoUp={goUp}
                  onMoveEntriesToDirectory={moveEntriesToDirectory}
                  onNavigate={(path) => void navigateToPath(path)}
                  onOpenContextMenu={(x, y, entry, entryPath) => {
                    if (x < 0 || y < 0) return;
                    ctxEntryPathRef.current = entryPath;
                    if (!entry) {
                      setSelected([]);
                      setCtxMenu({ x, y, entry: null, selectedEntries: [] });
                      return;
                    }
                    const menuSelectedEntries = selected
                      .map((path) => entryByPath.get(path))
                      .filter(Boolean) as sftp_svc.FileEntry[];
                    const canEditEntry = canExternalEdit(entry);
                    setCtxMenu({
                      x,
                      y,
                      entry,
                      canExternalEdit: canEditEntry,
                      selectedEntries: menuSelectedEntries,
                    });
                    if (menuSelectedEntries.length <= 1 && canEditEntry) {
                      void loadEditorSettings({ surfaceMode: "toast" });
                    }
                  }}
                  onRenameCancel={() => setRename(null)}
                  onRenameCommit={commitRename}
                  onRetry={() => void refreshTree()}
                  onRetryExpand={retryExpand}
                  onToggleExpand={toggleExpand}
                  renamePath={renamePath}
                  rows={rows}
                  selected={selected}
                  setSelected={setSelected}
                  draggedPathsRef={draggedPathsRef}
                  dropTarget={dropTarget}
                  setDropTarget={setDropTarget}
                />
              }
            />
            <div
              className="flex items-center justify-between gap-2 border-t px-2 py-1 text-[11px] text-muted-foreground"
              data-testid="sftp-status-bar"
            >
              <span className="min-w-0 truncate">
                {dropTarget
                  ? t("sftp.tree.dropHint", { count: dropTarget.count, target: dropTarget.path })
                  : selected.length > 1
                    ? t("sftp.selectedItems", { count: selected.length, size: formatBytes(selectedTotalSize) })
                    : clipboard?.items.length
                      ? clipboard.mode === "cut"
                        ? t("sftp.clipboardCut", { count: clipboard.items.length })
                        : t("sftp.clipboardCopy", { count: clipboard.items.length })
                      : t("sftp.ready")}
              </span>
              <span className="flex shrink-0 items-center gap-0.5">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-xs" title={t("sftp.uploadTo")} aria-label={t("sftp.uploadTo")}>
                      <Upload className="h-3.5 w-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => void pickAndUpload("file")}>
                      <Upload className="h-4 w-4" />
                      {t("sftp.upload")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void pickAndUpload("dir")}>
                      <FolderUp className="h-4 w-4" />
                      {t("sftp.uploadDir")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => setNameDialog("folder")}
                  title={t("sftp.newFolder")}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </Button>
              </span>
            </div>
            <TransferSection tabId={tabId} transfers={tabTransfers} />
          </div>
        </div>
      </div>

      {ctxMenu && (
        <FloatingMenu
          key={`${ctxMenu.x}:${ctxMenu.y}:${ctxMenu.entry?.name ?? ""}`}
          canPaste={!!clipboard?.items.length}
          canOpenTransfer={canOpenTransfer}
          ctx={ctxMenu}
          externalEditors={availableExternalEditors}
          defaultEditorId={externalEditorSettings?.defaultEditorId}
          onAction={handleCtxAction}
          onOpenWithEditor={handleCtxOpenWithEditor}
          onClose={() => setCtxMenu(null)}
        />
      )}

      <ExternalEditPendingDialog
        open={pendingDialogOpen}
        onOpenChange={setPendingDialogOpen}
        pendingItems={pendingItems}
        savingSessionId={savingSessionId}
        autoSavePhases={autoSavePhases}
        mergePrepareErrors={mergePrepareErrors}
        continueEditLabel={continueEditLabel}
        onOpenErrorDetail={openErrorDetail}
        onMerge={handlePendingMerge}
        onAcceptRemote={handlePendingAcceptRemote}
        onOverwrite={handlePendingOverwrite}
        onContinueEdit={handlePendingContinueEdit}
      />

      {safeCompareResult && (
        <ExternalEditCompareWorkbench compareResult={safeCompareResult} onDismiss={dismissCompare} />
      )}

      {safeMergeResult && (
        <ExternalEditMergeWorkbench
          mergeResult={safeMergeResult}
          savingSessionId={savingSessionId}
          onClose={() => {
            setPreparedMergeResult(null);
            dismissMerge();
          }}
          onError={() => setError(t(EXTERNAL_EDIT_SAFE_ERROR_KEY))}
        />
      )}

      <Dialog open={!!safeSelectedError} onOpenChange={(open) => !open && dismissErrorDetail()}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("externalEdit.error.title")}</DialogTitle>
            <DialogDescription>{safeSelectedError ? `${safeSelectedError.remotePath}` : ""}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <div>
              <div className="text-xs text-muted-foreground">{t("externalEdit.error.summaryLabel")}</div>
              <div>{safeSelectedError?.lastError?.summary || ""}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t("externalEdit.error.stepLabel")}</div>
              <div>{safeSelectedError?.lastError?.step || ""}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t("externalEdit.error.suggestionLabel")}</div>
              <div>{safeSelectedError?.lastError?.suggestion || ""}</div>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {conflictDialog}
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t("sftp.deleteConfirmTitle")}
        description={
          deleteTarget?.paths.length === 1
            ? t("sftp.deleteConfirmDesc", { name: deleteTarget.paths[0]?.name ?? "" })
            : t("sftp.deleteMultiDesc", { count: deleteTarget?.paths.length ?? 0 })
        }
        cancelText={t("action.cancel")}
        confirmText={t("action.delete")}
        onConfirm={handleDelete}
      />
      <NameDialog
        open={!!nameDialog}
        title={nameDialog === "folder" ? t("sftp.newFolder") : t("sftp.newFile")}
        placeholder={nameDialog === "folder" ? t("sftp.folderNamePlaceholder") : t("sftp.filenamePlaceholder")}
        onCancel={() => setNameDialog(null)}
        onSubmit={submitNewName}
      />
      <PermissionDialog
        sessionId={sessionId}
        target={permissionTarget}
        onClose={() => setPermissionTarget(null)}
        onSaved={() => void refreshTree()}
      />
      <PropertiesDialog sessionId={sessionId} target={propertiesTarget} onClose={() => setPropertiesTarget(null)} />
      <Dialog open={!!builtInBlock} onOpenChange={(open) => !open && setBuiltInBlock(null)}>
        <DialogContent className="max-w-md" data-testid="built-in-editor-blocked">
          <DialogHeader>
            <DialogTitle>{t("externalEdit.builtIn.blockedTitle")}</DialogTitle>
            <DialogDescription>{builtInBlock ? t(builtInBlock.reasonKey) : ""}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                openSettingsTab(t("nav.settings"), "external-edit");
                setBuiltInBlock(null);
              }}
            >
              {t("externalEdit.builtIn.goToSettings")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (builtInBlock) startDownload(transferTarget, builtInBlock.remotePath);
                setBuiltInBlock(null);
              }}
            >
              {t("externalEdit.builtIn.download")}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                const blocked = builtInBlock;
                setBuiltInBlock(null);
                if (blocked) void handleOpenWithExternalEditor(blocked.remotePath);
              }}
            >
              {t("externalEdit.builtIn.openExternal")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
