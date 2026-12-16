import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AlertTriangle, ArrowUp, FolderPlus, FolderTree, Home, Loader2, RefreshCw, Unplug } from "lucide-react";
import { Button, ConfirmDialog, Input, cn } from "@opskat/ui";
import type { TransferSource } from "@/stores/tabStore";
import {
  formatTransferSourceLabel,
  sameTransferSource,
  useTransferStore,
  type TransferSideRuntime,
} from "@/stores/transferStore";
import { useSFTPStore, type XferTransferMeta } from "@/stores/sftpStore";
import { useWriteTargetSettler } from "@/components/common/useWriteTargetSettler";
import {
  PermissionDialog,
  type FilePropertiesData,
  type PermissionApplyData,
} from "@/components/terminal/file-manager/PermissionDialog";
import { PropertiesDialog } from "@/components/terminal/file-manager/PropertiesDialog";
import { useNativeFileDrop } from "@/components/terminal/file-manager/useNativeFileDrop";
import { getExternalEditSettings, type ExternalEditSettings } from "@/lib/externalEditApi";
import { filterAvailableExternalEditors } from "@/lib/remoteFileEditor";
import { pathBaseName } from "@/lib/pathBaseName";
import { notifyCopied, notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";
import { getTransferProvider, type TransferCapabilities, type TransferEntry, type TransferSide } from "./providers";
import { resolveWriteTargets } from "./resolveWriteTargets";
import {
  buildStartTransferRequest,
  formatSourceLocation,
  formatTransferDisplayName,
  getCrossTransferDirection,
} from "./xferRequest";
import { SourceSwitcher } from "./SourceSwitcher";
import { TransferFolderTree } from "./TransferFolderTree";
import { TransferFileTable, type InlineEditState } from "./TransferFileTable";
import { TransferContextMenu, type TransferContextMenuState, type TransferMenuAction } from "./TransferContextMenu";

const TREE_WIDE_THRESHOLD_PX = 440;
const EXTRA_COLUMN_THRESHOLD_PX = 680;

const EMPTY_CAPABILITIES: TransferCapabilities = {
  canCreateFile: false,
  canCreateFolder: false,
  canRename: false,
  canDelete: false,
  deleteIsTrash: false,
  canCopyPaste: false,
  canOpenDefault: false,
  canReveal: false,
  canEditRemote: false,
  canCopyLink: false,
  canPermissions: false,
  canProperties: false,
};

export interface TransferPaneHandle {
  triggerCopy: () => void;
  triggerCut: () => void;
  triggerPaste: () => void;
  triggerRename: () => void;
  triggerDelete: () => void;
}

export interface TransferDragPayload {
  side: TransferSide;
  entries: TransferEntry[];
}

export interface TransferPaneProps {
  ref?: Ref<TransferPaneHandle>;
  tabId: string;
  side: TransferSide;
  source: TransferSource;
  otherSource: TransferSource;
  otherDir: string;
  runtime: TransferSideRuntime;
  isTabActive: boolean;
  isActiveSide: boolean;
  onActivateSide: () => void;
  onSwitcherOpenChange: (open: boolean) => void;
  getDragPayload: () => TransferDragPayload | null;
  dropHighlightDir: string | null;
  dragStatusText: string | null;
  onDragStartEntries: (entries: TransferEntry[]) => void;
  onDragEndEntries: () => void;
  onDragHoverTarget: (targetDir: string) => void;
  onDragLeavePane: () => void;
  onCrossSideTransfer: (
    srcSide: TransferSide,
    entries: TransferEntry[],
    targetDir: string,
    moveSource: boolean,
    clearClipboardOnStart?: boolean
  ) => void;
  style?: React.CSSProperties;
}

export function TransferPane({
  ref,
  tabId,
  side,
  source,
  otherSource,
  otherDir,
  runtime,
  isTabActive,
  isActiveSide,
  onActivateSide,
  onSwitcherOpenChange,
  getDragPayload,
  dropHighlightDir,
  dragStatusText,
  onDragStartEntries,
  onDragEndEntries,
  onDragHoverTarget,
  onDragLeavePane,
  onCrossSideTransfer,
  style,
}: TransferPaneProps) {
  const { t } = useTranslation();
  const paneRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState<number>(700);
  const [pathDraft, setPathDraft] = useState(runtime.dir);
  const [editingPath, setEditingPath] = useState(false);

  const [loadedCapabilities, setLoadedCapabilities] = useState<TransferCapabilities>(EMPTY_CAPABILITIES);
  const [ctxMenu, setCtxMenu] = useState<TransferContextMenuState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<TransferEntry[]>([]);
  const [pendingSwitchSource, setPendingSwitchSource] = useState<TransferSource | null>(null);
  const [permissionEntry, setPermissionEntry] = useState<TransferEntry | null>(null);
  const [propertiesEntry, setPropertiesEntry] = useState<TransferEntry | null>(null);
  const [externalEditorSettings, setExternalEditorSettings] = useState<ExternalEditSettings | null>(null);
  const editorSettingsReqRef = useRef(0);
  const [prevScope, setPrevScope] = useState({ source, dir: runtime.dir });
  if (prevScope.source !== source || prevScope.dir !== runtime.dir) {
    setPrevScope({ source, dir: runtime.dir });
    setInlineEdit(null);
    setCtxMenu(null);
  }

  const { settle, conflictDialog } = useWriteTargetSettler();

  const treeWideVisible = useTransferStore((s) => s.treeWideVisible);
  const treeNarrowVisible = useTransferStore((s) => s.treeNarrowVisible);
  const treeWidth = useTransferStore((s) => s.treeWidth);
  const treeHeight = useTransferStore((s) => s.treeHeight);
  const clipboard = useTransferStore((s) => s.clipboard);
  const toggleTreeVisible = useTransferStore((s) => s.toggleTreeVisible);
  const switchSource = useTransferStore((s) => s.switchSource);
  const cancelActiveTransfersForSide = useTransferStore((s) => s.cancelActiveTransfersForSide);
  const reconnectSide = useTransferStore((s) => s.reconnectSide);
  const navigateSide = useTransferStore((s) => s.navigateSide);
  const goHomeSide = useTransferStore((s) => s.goHomeSide);
  const goParentSide = useTransferStore((s) => s.goParentSide);
  const refreshSide = useTransferStore((s) => s.refreshSide);
  const refreshAfterMutation = useTransferStore((s) => s.refreshAfterMutation);
  const loadMoreSide = useTransferStore((s) => s.loadMoreSide);
  const setSort = useTransferStore((s) => s.setSort);
  const selectEntry = useTransferStore((s) => s.selectEntry);
  const clearSelection = useTransferStore((s) => s.clearSelection);
  const setClipboard = useTransferStore((s) => s.setClipboard);
  const clearClipboard = useTransferStore((s) => s.clearClipboard);

  useEffect(() => {
    const el = paneRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const initialWidth = el.getBoundingClientRect().width;
    if (initialWidth > 0) {
      setPaneWidth(initialWidth);
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setPaneWidth(entry.contentRect.width);
        }
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const provider = source.kind === "empty" ? null : getTransferProvider(source.kind);
  const providerCtx = useMemo(() => ({ source, sessionId: runtime.sessionId }), [source, runtime.sessionId]);
  const capabilities = provider ? loadedCapabilities : EMPTY_CAPABILITIES;

  useEffect(() => {
    if (!provider) return;
    let cancelled = false;
    provider
      .getCapabilities(providerCtx)
      .then((caps) => {
        if (!cancelled) setLoadedCapabilities(caps);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadedCapabilities(EMPTY_CAPABILITIES);
          toast.error(errorMessage(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [provider, providerCtx]);

  const activeCtxMenu = isActiveSide ? ctxMenu : null;

  const availableExternalEditors = useMemo(
    () => filterAvailableExternalEditors(externalEditorSettings),
    [externalEditorSettings]
  );

  const loadExternalEditorSettings = useCallback(() => {
    const reqId = ++editorSettingsReqRef.current;
    void getExternalEditSettings()
      .then((data) => {
        if (reqId === editorSettingsReqRef.current) {
          setExternalEditorSettings(data);
        }
      })
      .catch(() => undefined);
  }, []);

  const isWideTree = paneWidth >= TREE_WIDE_THRESHOLD_PX;
  const treeVisible = isWideTree ? treeWideVisible : treeNarrowVisible;
  const showExtraColumn = paneWidth >= EXTRA_COLUMN_THRESHOLD_PX;

  const canGoParent = provider ? provider.getParentPath(runtime.dir) !== null : false;
  const canWriteInDir = provider ? provider.canWriteInDir(runtime.dir) : false;

  const isSameSideClipboard = Boolean(
    clipboard &&
    clipboard.tabId === tabId &&
    clipboard.side === side &&
    sameTransferSource(clipboard.source, source) &&
    clipboard.items.length > 0
  );
  const isCrossSideClipboard = Boolean(
    clipboard && clipboard.tabId === tabId && clipboard.side !== side && clipboard.items.length > 0
  );
  const canPasteHere = Boolean(
    provider && capabilities.canCopyPaste && canWriteInDir && (isSameSideClipboard || isCrossSideClipboard)
  );

  const transferDirection = useMemo(
    () => (otherSource.kind === "empty" ? undefined : getCrossTransferDirection(source, otherSource)),
    [otherSource, source]
  );

  const transferToOtherLabel = useMemo(() => {
    if (otherSource.kind === "empty" || !transferDirection) return undefined;
    const target = formatSourceLocation(otherSource, otherDir);
    if (transferDirection === "upload") return t("transfer.menu.uploadTo", { target });
    if (transferDirection === "download") return t("transfer.menu.downloadTo", { target });
    return t("transfer.menu.copyTo", { target });
  }, [otherDir, otherSource, t, transferDirection]);

  const selectedEntries = useMemo(() => {
    if (runtime.selectedKeys.length === 0) return [];
    const byPath = new Map(runtime.entries.map((e) => [e.path, e]));
    return runtime.selectedKeys.map((k) => byPath.get(k)).filter((item): item is TransferEntry => Boolean(item));
  }, [runtime.entries, runtime.selectedKeys]);

  const cutKeys = useMemo(() => {
    if (
      !clipboard ||
      clipboard.mode !== "cut" ||
      clipboard.tabId !== tabId ||
      clipboard.side !== side ||
      !sameTransferSource(clipboard.source, source)
    ) {
      return undefined;
    }
    return new Set(clipboard.items.map((item) => item.path));
  }, [clipboard, side, source, tabId]);

  const handleCopyOrCut = useCallback(
    (mode: "copy" | "cut", entriesOverride?: TransferEntry[]) => {
      if (!provider || !capabilities.canCopyPaste) return;
      const targets = (entriesOverride ?? selectedEntries).filter((e) => provider.isEntryMutable(e));
      if (targets.length === 0) return;
      setClipboard(tabId, side, mode, targets);
    },
    [capabilities.canCopyPaste, provider, selectedEntries, setClipboard, side, tabId]
  );

  const handleSameSideMove = useCallback(
    async (entries: TransferEntry[], targetDir: string) => {
      if (!provider || entries.length === 0) return;
      const accepted = await resolveWriteTargets({
        entries,
        targetDir,
        dstProvider: provider,
        dstCtx: providerCtx,
        settle,
        t,
        isSameSide: true,
        skipUnchangedPath: true,
      });
      if (accepted.length === 0) return;
      try {
        await provider.pasteItems(providerCtx, targetDir, "cut", accepted);
        notifySuccess(t("transfer.toast.pasted"));
        await refreshAfterMutation(tabId, side);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [provider, providerCtx, refreshAfterMutation, settle, side, t, tabId]
  );

  const handlePaste = useCallback(async () => {
    if (!provider || !clipboard || clipboard.tabId !== tabId || clipboard.items.length === 0) return;

    if (isCrossSideClipboard) {
      onCrossSideTransfer(
        clipboard.side,
        clipboard.items,
        runtime.dir,
        clipboard.mode === "cut",
        clipboard.mode === "cut"
      );
      return;
    }

    if (!canPasteHere || !isSameSideClipboard) return;

    const accepted = await resolveWriteTargets({
      entries: clipboard.items,
      targetDir: runtime.dir,
      dstProvider: provider,
      dstCtx: providerCtx,
      settle,
      t,
      isSameSide: true,
      skipUnchangedPath: clipboard.mode === "cut",
    });

    if (accepted.length === 0) return;

    try {
      await provider.pasteItems(providerCtx, runtime.dir, clipboard.mode, accepted);
      if (clipboard.mode === "cut") {
        clearClipboard();
      }
      notifySuccess(t("transfer.toast.pasted"));
      await refreshAfterMutation(tabId, side);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [
    canPasteHere,
    clearClipboard,
    clipboard,
    isCrossSideClipboard,
    isSameSideClipboard,
    onCrossSideTransfer,
    provider,
    providerCtx,
    refreshAfterMutation,
    runtime.dir,
    settle,
    side,
    t,
    tabId,
  ]);

  const handleStartRename = useCallback(
    (entryOverride?: TransferEntry) => {
      if (!provider || !capabilities.canRename) return;
      const target = entryOverride ?? (selectedEntries.length === 1 ? selectedEntries[0] : undefined);
      if (!target || !provider.isEntryMutable(target)) return;
      setInlineEdit({ mode: "rename", entry: target });
    },
    [capabilities.canRename, provider, selectedEntries]
  );

  const handleRequestDelete = useCallback(
    (entriesOverride?: TransferEntry[]) => {
      if (!provider || !capabilities.canDelete) return;
      const targets = (entriesOverride ?? selectedEntries).filter((e) => provider.isEntryMutable(e));
      if (targets.length === 0) return;
      setDeleteTargets(targets);
    },
    [capabilities.canDelete, provider, selectedEntries]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!provider || deleteTargets.length === 0) return;
    const targets = deleteTargets;
    setDeleteTargets([]);
    try {
      const results = await provider.deleteItems(providerCtx, targets);
      let failCount = 0;
      for (const res of results) {
        if (res.error) {
          failCount += 1;
          toast.error(
            t(capabilities.deleteIsTrash ? "transfer.error.trashItemFailed" : "transfer.error.deleteItemFailed", {
              name: res.name,
              error: res.error,
            })
          );
        }
      }
      if (failCount === 0) {
        notifySuccess(t(capabilities.deleteIsTrash ? "transfer.toast.trashed" : "transfer.toast.deleted"));
      }
      clearSelection(tabId, side);
      await refreshAfterMutation(tabId, side);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [
    capabilities.deleteIsTrash,
    clearSelection,
    deleteTargets,
    provider,
    providerCtx,
    refreshAfterMutation,
    side,
    t,
    tabId,
  ]);

  const handleInlineCommit = useCallback(
    async (rawValue: string) => {
      const current = inlineEdit;
      setInlineEdit(null);
      if (!current || !provider) return;

      const trimmed = rawValue.trim();
      if (!trimmed) return;

      if (current.mode === "rename") {
        if (trimmed === current.entry.name) return;
        const duplicate = runtime.entries.some((e) => e.path !== current.entry.path && e.name === trimmed);
        if (duplicate) {
          toast.error(t("transfer.error.nameExists", { name: trimmed }));
          return;
        }
        try {
          await provider.rename(providerCtx, current.entry, trimmed);
          notifySuccess(t("transfer.toast.renamed"));
          await refreshAfterMutation(tabId, side);
        } catch (err) {
          toast.error(errorMessage(err));
        }
        return;
      }

      // 新建文件夹或新建文件
      const duplicate = runtime.entries.some((e) => e.name === trimmed);
      if (duplicate) {
        toast.error(t("transfer.error.nameExists", { name: trimmed }));
        return;
      }

      try {
        if (current.mode === "newFolder") {
          await provider.mkdir(providerCtx, runtime.dir, trimmed);
        } else if (provider.createFile) {
          await provider.createFile(providerCtx, runtime.dir, trimmed);
        }
        notifySuccess(t("transfer.toast.created"));
        await refreshAfterMutation(tabId, side);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [inlineEdit, provider, providerCtx, refreshAfterMutation, runtime.dir, runtime.entries, side, t, tabId]
  );

  useImperativeHandle(
    ref,
    () => ({
      triggerCopy: () => handleCopyOrCut("copy"),
      triggerCut: () => handleCopyOrCut("cut"),
      triggerPaste: () => {
        void handlePaste();
      },
      triggerRename: () => handleStartRename(),
      triggerDelete: () => handleRequestDelete(),
    }),
    [handleCopyOrCut, handlePaste, handleRequestDelete, handleStartRename]
  );

  const handleSelectSource = useCallback(
    (next: TransferSource) => {
      if (useTransferStore.getState().hasActiveTransfersForSide(tabId, side)) {
        setPendingSwitchSource(next);
        return;
      }
      void switchSource(tabId, side, next);
    },
    [switchSource, tabId, side]
  );

  const handleConfirmSwitchSource = useCallback(() => {
    const next = pendingSwitchSource;
    setPendingSwitchSource(null);
    if (!next) return;
    cancelActiveTransfersForSide(tabId, side);
    void switchSource(tabId, side, next);
  }, [cancelActiveTransfersForSide, pendingSwitchSource, side, switchSource, tabId]);

  const handleDragStartEntry = useCallback(
    (e: React.DragEvent, entry: TransferEntry) => {
      if (!provider || !provider.isEntryMutable(entry)) {
        e.preventDefault();
        return;
      }
      let dragged: TransferEntry[];
      if (runtime.selectedKeys.includes(entry.path) && selectedEntries.length > 0) {
        dragged = selectedEntries.filter((item) => provider.isEntryMutable(item));
      } else {
        selectEntry(tabId, side, entry.path, "single");
        dragged = [entry];
      }
      if (dragged.length === 0) {
        e.preventDefault();
        return;
      }
      e.dataTransfer?.setData("text/plain", dragged.map((item) => item.path).join("\n"));
      onDragStartEntries(dragged);
    },
    [onDragStartEntries, provider, runtime.selectedKeys, selectEntry, selectedEntries, side, tabId]
  );

  const isSameSideDropBlocked = useCallback(
    (entries: TransferEntry[], targetDir: string): boolean => {
      if (targetDir === runtime.dir) return true;
      return entries.some(
        (item) =>
          item.path === targetDir ||
          (item.isDir && (targetDir.startsWith(`${item.path}/`) || targetDir.startsWith(`${item.path}\\`)))
      );
    },
    [runtime.dir]
  );

  const handleDragOverDir = useCallback(
    (e: React.DragEvent, targetDir: string, targetEntry?: TransferEntry) => {
      const payload = getDragPayload();
      if (!payload || !provider) return;
      if (targetEntry?.isBucket) return;
      if (!provider.canWriteInDir(targetDir)) return;
      if (payload.side === side && isSameSideDropBlocked(payload.entries, targetDir)) return;
      e.preventDefault();
      onDragHoverTarget(targetDir);
    },
    [getDragPayload, isSameSideDropBlocked, onDragHoverTarget, provider, side]
  );

  const handleDragLeaveArea = useCallback(
    (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      onDragLeavePane();
    },
    [onDragLeavePane]
  );

  const handleDropOnDir = useCallback(
    (e: React.DragEvent, targetDir: string, targetEntry?: TransferEntry) => {
      const payload = getDragPayload();
      onDragEndEntries();
      if (!payload || !provider) return;
      e.preventDefault();

      if (payload.side === side) {
        if (targetEntry?.isBucket || !provider.canWriteInDir(targetDir)) return;
        if (isSameSideDropBlocked(payload.entries, targetDir)) return;
        void handleSameSideMove(payload.entries, targetDir);
        return;
      }

      if (targetEntry?.isBucket) {
        toast.error(t("transfer.error.targetNotWritable"));
        return;
      }

      onCrossSideTransfer(payload.side, payload.entries, targetDir, false, false);
    },
    [
      getDragPayload,
      handleSameSideMove,
      isSameSideDropBlocked,
      onCrossSideTransfer,
      onDragEndEntries,
      provider,
      side,
      t,
    ]
  );

  const handlePathKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      setEditingPath(false);
      (e.currentTarget as HTMLInputElement).blur();
      void navigateSide(tabId, side, pathDraft);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setPathDraft(runtime.dir);
      setEditingPath(false);
      (e.currentTarget as HTMLInputElement).blur();
    }
  };

  const handleEntryContextMenu = useCallback(
    (e: React.MouseEvent, entry: TransferEntry) => {
      onActivateSide();
      let targets: TransferEntry[];
      if (runtime.selectedKeys.includes(entry.path)) {
        targets = selectedEntries.length > 0 ? selectedEntries : [entry];
      } else {
        selectEntry(tabId, side, entry.path, "single");
        targets = [entry];
      }
      setCtxMenu({ x: e.clientX, y: e.clientY, entry, selectedEntries: targets });
      if (capabilities.canEditRemote && !entry.isDir && targets.length === 1) {
        loadExternalEditorSettings();
      }
    },
    [
      capabilities.canEditRemote,
      loadExternalEditorSettings,
      onActivateSide,
      runtime.selectedKeys,
      selectEntry,
      selectedEntries,
      side,
      tabId,
    ]
  );

  const handleBlankContextMenu = useCallback(
    (e: React.MouseEvent) => {
      onActivateSide();
      setCtxMenu({ x: e.clientX, y: e.clientY, entry: null, selectedEntries: [] });
    },
    [onActivateSide]
  );

  const handleMenuAction = useCallback(
    (action: TransferMenuAction) => {
      const currentMenu = ctxMenu;
      setCtxMenu(null);
      if (!provider || !currentMenu) return;

      const entry = currentMenu.entry;
      const targets = currentMenu.selectedEntries;

      switch (action) {
        case "transferToOther":
          if (targets.length > 0) {
            onCrossSideTransfer(side, targets, otherDir, false, false);
          }
          break;
        case "open":
          if (entry?.isDir) {
            void navigateSide(tabId, side, entry.path);
          }
          break;
        case "openDefault":
          if (entry && provider.openDefault) {
            void provider.openDefault(providerCtx, entry).catch((err) => toast.error(errorMessage(err)));
          }
          break;
        case "edit":
          if (entry && provider.editRemote) {
            void provider.editRemote(providerCtx, entry).catch((err) => toast.error(errorMessage(err)));
          }
          break;
        case "externalEdit":
          if (entry && provider.editRemoteExternal) {
            void provider.editRemoteExternal(providerCtx, entry).catch((err) => toast.error(errorMessage(err)));
          }
          break;
        case "copy":
          handleCopyOrCut("copy", targets);
          break;
        case "cut":
          handleCopyOrCut("cut", targets);
          break;
        case "paste":
          void handlePaste();
          break;
        case "rename":
          if (entry) handleStartRename(entry);
          break;
        case "newFolder":
          if (canWriteInDir && capabilities.canCreateFolder) {
            setInlineEdit({ mode: "newFolder" });
          }
          break;
        case "newFile":
          if (canWriteInDir && capabilities.canCreateFile) {
            setInlineEdit({ mode: "newFile" });
          }
          break;
        case "reveal":
          if (entry && provider.reveal) {
            void provider.reveal(providerCtx, entry).catch((err) => toast.error(errorMessage(err)));
          }
          break;
        case "copyPath": {
          const text = entry ? targets.map((item) => item.path).join("\n") : runtime.dir;
          if (!text) break;
          void navigator.clipboard
            ?.writeText(text)
            .then(() => notifyCopied(t("transfer.toast.pathCopied")))
            .catch((err) => toast.error(errorMessage(err)));
          break;
        }
        case "copyLink":
          if (entry && provider.copyLink) {
            void provider
              .copyLink(providerCtx, entry)
              .then((url) => navigator.clipboard?.writeText(url))
              .then(() => notifyCopied(t("transfer.toast.linkCopied")))
              .catch((err) => toast.error(errorMessage(err)));
          }
          break;
        case "permission":
          if (entry && capabilities.canPermissions) {
            setPermissionEntry(entry);
          }
          break;
        case "properties":
          if (entry && capabilities.canProperties && provider.canShowProperties(entry)) {
            setPropertiesEntry(entry);
          }
          break;
        case "delete":
          handleRequestDelete(targets);
          break;
        case "refresh":
          void refreshSide(tabId, side);
          break;
      }
    },
    [
      canWriteInDir,
      capabilities.canCreateFile,
      capabilities.canCreateFolder,
      capabilities.canPermissions,
      capabilities.canProperties,
      ctxMenu,
      handleCopyOrCut,
      handlePaste,
      handleRequestDelete,
      handleStartRename,
      navigateSide,
      onCrossSideTransfer,
      otherDir,
      provider,
      providerCtx,
      refreshSide,
      runtime.dir,
      side,
      t,
      tabId,
    ]
  );

  const handleOpenWithEditor = useCallback(
    (editorId: string) => {
      const entry = ctxMenu?.entry;
      setCtxMenu(null);
      if (!provider?.editRemoteExternal || !entry) return;
      void provider.editRemoteExternal(providerCtx, entry, editorId).catch((err) => toast.error(errorMessage(err)));
    },
    [ctxMenu, provider, providerCtx]
  );

  const loadEntryProperties = useCallback(
    async (targetPath: string): Promise<FilePropertiesData> => {
      if (!provider?.getProperties) {
        throw new Error("Properties not supported");
      }
      const entry = (permissionEntry?.path === targetPath ? permissionEntry : null) ??
        (propertiesEntry?.path === targetPath ? propertiesEntry : null) ??
        runtime.entries.find((e) => e.path === targetPath) ?? {
          path: targetPath,
          name: targetPath.split(/[\\/]/).pop() ?? targetPath,
          isDir: false,
          size: 0,
          modTime: 0,
          extra: "",
        };
      return provider.getProperties(providerCtx, entry);
    },
    [permissionEntry, propertiesEntry, provider, providerCtx, runtime.entries]
  );

  const applyEntryPermissions = useCallback(
    async (req: PermissionApplyData): Promise<void> => {
      if (!provider?.applyPermissions) {
        throw new Error("Permissions not supported");
      }
      await provider.applyPermissions(providerCtx, req);
    },
    [provider, providerCtx]
  );

  // 连接状态标签文案：SSH 复用/独立，OSS 对象存储，本机/空不显示
  let connectionBadge: string | null = null;
  if (source.kind === "ssh" && runtime.connectionStatus === "connected") {
    connectionBadge = runtime.reused ? t("transfer.connection.reused") : t("transfer.connection.standalone");
  } else if (source.kind === "oss") {
    connectionBadge = t("transfer.connection.oss");
  }

  const showOverlay =
    source.kind === "ssh" &&
    (runtime.connectionStatus === "connecting" ||
      runtime.connectionStatus === "error" ||
      runtime.connectionStatus === "disconnected");

  const deleteConfirmDescription = useMemo(() => {
    if (deleteTargets.length === 0) return "";
    const single = deleteTargets.length === 1;
    if (capabilities.deleteIsTrash) {
      return single
        ? t("transfer.confirm.trashSingle", { name: deleteTargets[0].name })
        : t("transfer.confirm.trashMultiple", { count: deleteTargets.length });
    }
    const singleKey = capabilities.permanentDeleteSingleKey ?? "transfer.confirm.deleteSSHSingle";
    const multiKey = capabilities.permanentDeleteMultiKey ?? "transfer.confirm.deleteSSHDesc";
    return single ? t(singleKey, { name: deleteTargets[0].name }) : t(multiKey, { count: deleteTargets.length });
  }, [
    capabilities.deleteIsTrash,
    capabilities.permanentDeleteMultiKey,
    capabilities.permanentDeleteSingleKey,
    deleteTargets,
    t,
  ]);

  const currentDirRef = useRef(runtime.dir);
  useEffect(() => {
    currentDirRef.current = runtime.dir;
  }, [runtime.dir]);

  const canAcceptNativeDrop =
    source.kind === "ssh" && runtime.connectionStatus === "connected" && Boolean(runtime.sessionId);

  const uploadNativeLocalPaths = useCallback(
    async (localPaths: string[], remoteDir: string) => {
      if (!provider || source.kind !== "ssh" || !runtime.sessionId || localPaths.length === 0) return;
      const localProv = getTransferProvider("local");
      const localSource: TransferSource = { kind: "local" };
      let stats: Awaited<ReturnType<typeof localProv.statTargets>> = [];
      try {
        stats = await localProv.statTargets({ source: localSource, sessionId: null }, localPaths);
      } catch {
        stats = [];
      }

      const entries: TransferEntry[] = localPaths.map((p, idx) => {
        const st = stats[idx];
        return {
          path: p,
          name: pathBaseName(p),
          isDir: Boolean(st?.exists && st.isDir),
          size: st?.exists ? st.size : 0,
          modTime: st?.exists ? st.modTime : 0,
          extra: "",
        };
      });

      const accepted = await resolveWriteTargets({
        entries,
        targetDir: remoteDir,
        dstProvider: provider,
        dstCtx: providerCtx,
        settle,
        t,
        isSameSide: false,
      });
      if (accepted.length === 0) return;

      const srcDir = localProv.getParentPath(localPaths[0]) ?? "";
      const request = buildStartTransferRequest({
        srcSource: localSource,
        srcSessionId: null,
        srcDir,
        dstSource: source,
        dstSessionId: runtime.sessionId,
        dstDir: remoteDir,
        accepted,
        moveSource: false,
      });

      const xferMeta: XferTransferMeta = {
        // 源是系统拖入的本机路径，不绑定对侧面板；srcSide 指向接收上传的当前侧，避免切走或断开对侧误伤本传输。
        srcSide: side,
        dstSide: side,
        srcSource: localSource,
        dstSource: source,
        srcLabel: formatTransferSourceLabel(localSource),
        dstLabel: formatTransferSourceLabel(source),
        srcDir,
        dstDir: remoteDir,
        displayName: formatTransferDisplayName(accepted.map((item) => item.source)),
        itemCount: accepted.length,
        isRelay: false,
        moveSource: false,
      };

      try {
        await useSFTPStore.getState().startXferTransfer({
          tabId,
          direction: "upload",
          request,
          xferMeta,
          onFinished: (finished) => {
            const hadAnySuccess =
              finished.status === "done" ||
              (finished.status === "error" && (finished.failed?.length ?? 0) < accepted.length);
            if (!hadAnySuccess) return;
            void useTransferStore.getState().refreshMatchingLocation(source, remoteDir);
          },
        });
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [provider, providerCtx, runtime.sessionId, settle, side, source, t, tabId]
  );

  const isNativeDragOver = useNativeFileDrop({
    currentPathRef: currentDirRef,
    isActive: isTabActive,
    isOpen: canAcceptNativeDrop,
    panelRef: paneRef,
    uploadLocalPaths: uploadNativeLocalPaths,
  });

  const paneStyle = useMemo<CSSProperties>(
    () => ({
      ...style,
      ...({ "--wails-drop-target": canAcceptNativeDrop ? "drop" : undefined } as CSSProperties),
    }),
    [canAcceptNativeDrop, style]
  );

  return (
    <div
      ref={paneRef}
      data-testid={`transfer-pane-${side}`}
      data-active-side={isActiveSide ? "true" : "false"}
      onMouseDown={onActivateSide}
      style={paneStyle}
      className={cn(
        "relative flex flex-col min-w-0 min-h-0 overflow-hidden bg-background",
        "border-t-2",
        isActiveSide ? "border-t-primary" : "border-t-transparent",
        isNativeDragOver && "ring-2 ring-inset ring-primary/60"
      )}
    >
      {/* 标题行：来源切换器、连接状态、当前侧标记 */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-2.5 py-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <SourceSwitcher
            currentSource={source}
            otherSource={otherSource}
            onSelect={handleSelectSource}
            onOpenChange={onSwitcherOpenChange}
          />
          {connectionBadge && (
            <span
              data-testid="transfer-connection-badge"
              className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
            >
              {connectionBadge}
            </span>
          )}
        </div>
        {isActiveSide && (
          <span
            data-testid="transfer-active-indicator"
            className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary"
          >
            {t("transfer.status.activeSide")}
          </span>
        )}
      </div>

      {source.kind === "empty" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
          <span>{t("transfer.source.selectPrompt")}</span>
        </div>
      ) : (
        <div className="relative flex flex-1 flex-col min-h-0 min-w-0">
          {/* 工具栏 */}
          <div className="flex items-center gap-1 border-b border-border px-2 py-1">
            <Button
              type="button"
              size="icon"
              variant={treeVisible ? "secondary" : "ghost"}
              className="h-7 w-7 shrink-0"
              title={t("transfer.toolbar.toggleTree")}
              aria-label={t("transfer.toolbar.toggleTree")}
              data-testid="transfer-toggle-tree"
              onClick={() => toggleTreeVisible(isWideTree)}
            >
              <FolderTree className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 shrink-0"
              disabled={!canGoParent}
              title={t("transfer.toolbar.parentDir")}
              aria-label={t("transfer.toolbar.parentDir")}
              data-testid="transfer-parent-btn"
              onClick={() => void goParentSide(tabId, side)}
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 shrink-0"
              title={t("transfer.toolbar.homeDir")}
              aria-label={t("transfer.toolbar.homeDir")}
              data-testid="transfer-home-btn"
              onClick={() => void goHomeSide(tabId, side)}
            >
              <Home className="h-3.5 w-3.5" />
            </Button>
            <Input
              data-testid="transfer-path-input"
              value={editingPath ? pathDraft : runtime.dir}
              placeholder={t("transfer.toolbar.pathPlaceholder")}
              onFocus={() => {
                setPathDraft(runtime.dir);
                setEditingPath(true);
              }}
              onBlur={() => {
                setEditingPath(false);
              }}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={handlePathKeyDown}
              className="h-7 flex-1 min-w-0 text-xs font-mono"
            />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 shrink-0"
              disabled={!canWriteInDir || !capabilities.canCreateFolder}
              title={t("transfer.toolbar.newFolder")}
              aria-label={t("transfer.toolbar.newFolder")}
              data-testid="transfer-new-folder-btn"
              onClick={() => setInlineEdit({ mode: "newFolder" })}
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 shrink-0"
              title={t("transfer.toolbar.refresh")}
              aria-label={t("transfer.toolbar.refresh")}
              data-testid="transfer-refresh-btn"
              onClick={() => void refreshSide(tabId, side)}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", runtime.loading && "animate-spin")} />
            </Button>
          </div>

          {/* 目录树 + 文件表 */}
          <div
            className={cn("flex flex-1 min-h-0 min-w-0", isWideTree ? "flex-row" : "flex-col")}
            data-tree-layout={isWideTree ? "side" : "stacked"}
          >
            {treeVisible && (
              <div
                className={cn(
                  "shrink-0 overflow-hidden",
                  isWideTree ? "border-r border-border" : "border-b border-border"
                )}
                style={isWideTree ? { width: `${treeWidth}px` } : { height: treeHeight ? `${treeHeight}px` : "160px" }}
              >
                <TransferFolderTree
                  source={source}
                  sessionId={runtime.sessionId}
                  currentDir={runtime.dir}
                  ready={
                    runtime.connectionStatus === "connected" &&
                    (Boolean(runtime.dir) || (!runtime.loading && runtime.error === null && runtime.entries.length > 0))
                  }
                  onNavigate={(dir) => void navigateSide(tabId, side, dir)}
                  dropHighlightDir={dropHighlightDir}
                  onDragOverDir={handleDragOverDir}
                  onDragLeaveArea={handleDragLeaveArea}
                  onDropOnDir={handleDropOnDir}
                  className="h-full w-full"
                />
              </div>
            )}

            <TransferFileTable
              currentDir={runtime.dir}
              entries={runtime.entries}
              loading={runtime.loading}
              error={runtime.error}
              selectedKeys={runtime.selectedKeys}
              cutKeys={cutKeys}
              sortField={runtime.sortField}
              sortDir={runtime.sortDir}
              extraColumnLabelKey={provider?.extraColumnLabelKey ?? "transfer.columns.localType"}
              showExtraColumn={showExtraColumn}
              ossTruncated={runtime.ossTruncated}
              ossLoadingMore={runtime.ossLoadingMore}
              inlineEdit={inlineEdit}
              dropHighlightDir={dropHighlightDir}
              isEntryMutable={provider ? (entry) => provider.isEntryMutable(entry) : undefined}
              onSort={(field) => setSort(tabId, side, field)}
              onSelect={(key, mode, orderedKeys) => selectEntry(tabId, side, key, mode, orderedKeys)}
              onOpenDir={(path) => void navigateSide(tabId, side, path)}
              onRetry={() => void refreshSide(tabId, side)}
              onLoadMore={() => void loadMoreSide(tabId, side)}
              onEntryContextMenu={handleEntryContextMenu}
              onBlankContextMenu={handleBlankContextMenu}
              onInlineCommit={(value) => void handleInlineCommit(value)}
              onInlineCancel={() => setInlineEdit(null)}
              onDragStartEntry={handleDragStartEntry}
              onDragEndEntry={onDragEndEntries}
              onDragOverDir={handleDragOverDir}
              onDragLeaveArea={handleDragLeaveArea}
              onDropOnDir={handleDropOnDir}
            />
          </div>

          {/* 状态栏 */}
          <div
            data-testid="transfer-status-bar"
            className="flex items-center justify-between border-t border-border bg-muted/20 px-2.5 py-1 text-[11px] text-muted-foreground"
          >
            {dragStatusText ? (
              <span className="truncate font-medium text-primary">{dragStatusText}</span>
            ) : (
              <>
                <span>{t("transfer.status.itemCount", { count: runtime.entries.length })}</span>
                {runtime.selectedKeys.length > 0 && (
                  <span>{t("transfer.status.selectedCount", { count: runtime.selectedKeys.length })}</span>
                )}
              </>
            )}
          </div>

          {/* 连接态遮罩：仅遮挡当前侧，另一侧照常可用 */}
          {showOverlay && (
            <div
              data-testid="transfer-connection-overlay"
              className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background/90 p-6 text-center backdrop-blur-[1px]"
            >
              {runtime.connectionStatus === "connecting" && (
                <>
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  <div className="text-xs text-muted-foreground">{t("transfer.connection.connecting")}</div>
                </>
              )}
              {runtime.connectionStatus === "error" && (
                <>
                  <AlertTriangle className="h-5 w-5 text-destructive" />
                  <div className="text-xs font-medium text-foreground">{t("transfer.connection.failed")}</div>
                  {runtime.connectionError && (
                    <div className="max-w-sm break-words text-xs text-destructive">{runtime.connectionError}</div>
                  )}
                  <Button size="sm" variant="outline" onClick={() => void reconnectSide(tabId, side)}>
                    {t("transfer.connection.reconnect")}
                  </Button>
                </>
              )}
              {runtime.connectionStatus === "disconnected" && (
                <>
                  <Unplug className="h-5 w-5 text-warning" />
                  <div className="text-xs font-medium text-foreground">{t("transfer.connection.disconnected")}</div>
                  <Button size="sm" variant="outline" onClick={() => void reconnectSide(tabId, side)}>
                    {t("transfer.connection.reconnect")}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {activeCtxMenu && provider && (
        <TransferContextMenu
          ctx={activeCtxMenu}
          capabilities={capabilities}
          canWriteInDir={canWriteInDir}
          canPasteHere={canPasteHere}
          isEntryMutable={(entry) => provider.isEntryMutable(entry)}
          canShowProperties={(entry) => provider.canShowProperties(entry)}
          transferToOtherLabel={transferToOtherLabel}
          transferDirection={transferDirection}
          externalEditors={availableExternalEditors}
          defaultEditorId={externalEditorSettings?.defaultEditorId}
          onOpenWithEditor={handleOpenWithEditor}
          onAction={handleMenuAction}
          onClose={() => setCtxMenu(null)}
        />
      )}

      {conflictDialog}

      <ConfirmDialog
        open={pendingSwitchSource !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitchSource(null);
        }}
        title={t("transfer.confirm.switchSourceTitle")}
        description={t("transfer.confirm.switchSourceDesc")}
        cancelText={t("action.cancel")}
        confirmText={t("transfer.confirm.switchSourceConfirm")}
        onConfirm={handleConfirmSwitchSource}
      />

      <ConfirmDialog
        open={deleteTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setDeleteTargets([]);
        }}
        title={t(capabilities.deleteIsTrash ? "transfer.confirm.trashTitle" : "transfer.confirm.deleteTitle")}
        description={deleteConfirmDescription}
        cancelText={t("action.cancel")}
        confirmText={t(capabilities.deleteIsTrash ? "transfer.confirm.trashConfirm" : "transfer.confirm.deleteConfirm")}
        onConfirm={() => void handleConfirmDelete()}
      />

      <PermissionDialog
        target={
          permissionEntry
            ? { path: permissionEntry.path, entry: { name: permissionEntry.name, isDir: permissionEntry.isDir } }
            : null
        }
        onClose={() => setPermissionEntry(null)}
        onSaved={() => void refreshAfterMutation(tabId, side)}
        loadProperties={loadEntryProperties}
        applyPermissions={applyEntryPermissions}
      />

      <PropertiesDialog
        target={
          propertiesEntry
            ? { path: propertiesEntry.path, entry: { name: propertiesEntry.name, isDir: propertiesEntry.isDir } }
            : null
        }
        onClose={() => setPropertiesEntry(null)}
        loadProperties={loadEntryProperties}
      />
    </div>
  );
}
