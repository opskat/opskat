import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { cn } from "@opskat/ui";
import { useTabStore, type TransferTabMeta } from "@/stores/tabStore";
import { formatTransferSourceLabel, useTransferStore } from "@/stores/transferStore";
import { useSFTPStore, type XferTransferMeta } from "@/stores/sftpStore";
import { useWriteTargetSettler } from "@/components/common/useWriteTargetSettler";
import { errorMessage } from "@/lib/errorMessage";
import { getTransferProvider, type TransferEntry, type TransferSide } from "./providers";
import { resolveWriteTargets } from "./resolveWriteTargets";
import {
  buildStartTransferRequest,
  formatSourceLocation,
  formatTransferDisplayName,
  getCrossTransferDirection,
  isSideConnectedForTransfer,
} from "./xferRequest";
import { TransferPane, type TransferDragPayload, type TransferPaneHandle } from "./TransferPane";
import { TransferQueueBar } from "./TransferQueueBar";

const HORIZONTAL_THRESHOLD_PX = 800;

export interface TransferTabPanelProps {
  tabId: string;
  isActive: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

export function TransferTabPanel({ tabId, isActive }: TransferTabPanelProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const panesRef = useRef<HTMLDivElement>(null);
  const leftPaneRef = useRef<TransferPaneHandle>(null);
  const rightPaneRef = useRef<TransferPaneHandle>(null);
  const [containerWidth, setContainerWidth] = useState<number>(1200);
  const openSwitcherCountRef = useRef(0);

  const dragPayloadRef = useRef<TransferDragPayload | null>(null);
  const [dragPayload, setDragPayload] = useState<TransferDragPayload | null>(null);
  const [dropHover, setDropHover] = useState<{ side: TransferSide; dir: string } | null>(null);

  const { settle, conflictDialog } = useWriteTargetSettler();

  const tab = useTabStore((s) => s.tabs.find((item) => item.id === tabId));
  const runtime = useTransferStore((s) => s.tabs[tabId]);
  const activateTab = useTransferStore((s) => s.activateTab);
  const setActiveSide = useTransferStore((s) => s.setActiveSide);
  const toggleActiveSide = useTransferStore((s) => s.toggleActiveSide);
  const setSplitRatio = useTransferStore((s) => s.setSplitRatio);
  const navigateSide = useTransferStore((s) => s.navigateSide);
  const goParentSide = useTransferStore((s) => s.goParentSide);
  const selectAll = useTransferStore((s) => s.selectAll);
  const clearClipboard = useTransferStore((s) => s.clearClipboard);

  // 首次激活时才连接远程来源并加载目录（满足重启恢复延迟建连约定）
  useEffect(() => {
    if (!isActive) return;
    void activateTab(tabId);
  }, [isActive, tabId, activateTab]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const initialWidth = el.getBoundingClientRect().width;
    if (initialWidth > 0) {
      setContainerWidth(initialWidth);
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setContainerWidth(entry.contentRect.width);
        }
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const isHorizontal = containerWidth >= HORIZONTAL_THRESHOLD_PX;

  const handleSwitcherOpenChange = useCallback((open: boolean) => {
    openSwitcherCountRef.current = Math.max(0, openSwitcherCountRef.current + (open ? 1 : -1));
  }, []);

  const handleDividerMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const el = panesRef.current ?? rootRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (isHorizontal) {
          if (rect.width <= 0) return;
          const ratio = (moveEvent.clientX - rect.left) / rect.width;
          setSplitRatio(tabId, ratio);
        } else {
          if (rect.height <= 0) return;
          const ratio = (moveEvent.clientY - rect.top) / rect.height;
          setSplitRatio(tabId, ratio);
        }
      };

      const handleMouseUp = () => {
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
      };

      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    },
    [isHorizontal, setSplitRatio, tabId]
  );

  const getDragPayload = useCallback(() => dragPayloadRef.current, []);

  const handleDragStart = useCallback((side: TransferSide, entries: TransferEntry[]) => {
    const payload: TransferDragPayload = { side, entries };
    dragPayloadRef.current = payload;
    setDragPayload(payload);
    setDropHover(null);
  }, []);

  const handleDragEnd = useCallback(() => {
    dragPayloadRef.current = null;
    setDragPayload(null);
    setDropHover(null);
  }, []);

  const handleDragHover = useCallback((side: TransferSide, dir: string) => {
    setDropHover((prev) => (prev && prev.side === side && prev.dir === dir ? prev : { side, dir }));
  }, []);

  const handleDragLeavePane = useCallback((side: TransferSide) => {
    setDropHover((prev) => (prev?.side === side ? null : prev));
  }, []);

  const handleCrossSideTransfer = useCallback(
    async (
      srcSide: TransferSide,
      entries: TransferEntry[],
      targetDir: string,
      moveSource: boolean,
      clearClipboardOnStart = false
    ) => {
      const currentTab = useTabStore.getState().tabs.find((item) => item.id === tabId);
      const currentRuntime = useTransferStore.getState().tabs[tabId];
      if (!currentTab || currentTab.type !== "transfer" || !currentRuntime) return;

      const meta = currentTab.meta as TransferTabMeta;
      const dstSide: TransferSide = srcSide === "left" ? "right" : "left";
      const srcSource = meta[srcSide].source;
      const dstSource = meta[dstSide].source;
      const srcRuntime = currentRuntime[srcSide];
      const dstRuntime = currentRuntime[dstSide];

      if (srcSource.kind === "empty" || dstSource.kind === "empty") return;

      if (!isSideConnectedForTransfer(srcSource, srcRuntime) || !isSideConnectedForTransfer(dstSource, dstRuntime)) {
        toast.error(t("transfer.error.sideNotConnected"));
        return;
      }

      const srcProvider = getTransferProvider(srcSource.kind);
      const dstProvider = getTransferProvider(dstSource.kind);

      if (!dstProvider.canWriteInDir(targetDir)) {
        toast.error(t("transfer.error.targetNotWritable"));
        return;
      }

      const validEntries = entries.filter((item) => srcProvider.isEntryMutable(item));
      if (validEntries.length === 0) return;

      const accepted = await resolveWriteTargets({
        entries: validEntries,
        targetDir,
        dstProvider,
        dstCtx: { source: dstSource, sessionId: dstRuntime.sessionId },
        settle,
        t,
        isSameSide: false,
      });

      if (accepted.length === 0) return;

      const request = buildStartTransferRequest({
        srcSource,
        srcSessionId: srcRuntime.sessionId,
        srcDir: srcRuntime.dir,
        dstSource,
        dstSessionId: dstRuntime.sessionId,
        dstDir: targetDir,
        accepted,
        moveSource,
      });

      const direction = getCrossTransferDirection(srcSource, dstSource);
      const xferMeta: XferTransferMeta = {
        srcSide,
        dstSide,
        srcSource,
        dstSource,
        srcLabel: formatTransferSourceLabel(srcSource),
        dstLabel: formatTransferSourceLabel(dstSource),
        srcDir: srcRuntime.dir,
        dstDir: targetDir,
        displayName: formatTransferDisplayName(accepted.map((item) => item.source)),
        itemCount: accepted.length,
        isRelay: direction === "relay",
        moveSource,
      };

      try {
        const transferId = await useSFTPStore.getState().startXferTransfer({
          tabId,
          direction,
          request,
          xferMeta,
          onFinished: (finished) => {
            const hadAnySuccess =
              finished.status === "done" ||
              (finished.status === "error" && (finished.failed?.length ?? 0) < accepted.length);
            if (!hadAnySuccess) return;
            const store = useTransferStore.getState();
            void store.refreshMatchingLocation(dstSource, targetDir);
            if (moveSource) {
              void store.refreshMatchingLocation(srcSource, srcRuntime.dir);
            }
          },
        });
        if (transferId && clearClipboardOnStart) {
          clearClipboard();
        }
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [clearClipboard, settle, t, tabId]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!isActive || !runtime) return;
      if (isEditableTarget(e.target)) return;
      if (openSwitcherCountRef.current > 0) return;

      if (e.key === "Tab") {
        e.preventDefault();
        toggleActiveSide(tabId);
        return;
      }

      const activeSide = runtime.activeSide;
      const sideRuntime = runtime[activeSide];
      const paneHandle = activeSide === "left" ? leftPaneRef.current : rightPaneRef.current;
      const key = e.key.toLowerCase();
      const mod = e.metaKey || e.ctrlKey;

      if (mod && key === "c") {
        e.preventDefault();
        paneHandle?.triggerCopy();
        return;
      }

      if (mod && key === "x") {
        e.preventDefault();
        paneHandle?.triggerCut();
        return;
      }

      if (mod && key === "v") {
        e.preventDefault();
        paneHandle?.triggerPaste();
        return;
      }

      if (mod && key === "a") {
        e.preventDefault();
        selectAll(tabId, activeSide);
        return;
      }

      if (e.key === "F2") {
        e.preventDefault();
        paneHandle?.triggerRename();
        return;
      }

      if (e.key === "Delete" || (e.metaKey && e.key === "Backspace")) {
        if (sideRuntime.selectedKeys.length > 0) {
          e.preventDefault();
          paneHandle?.triggerDelete();
        }
        return;
      }

      if (e.key === "Enter") {
        if (sideRuntime.selectedKeys.length === 1) {
          const targetPath = sideRuntime.selectedKeys[0];
          const entry = sideRuntime.entries.find((item) => item.path === targetPath);
          if (entry?.isDir) {
            e.preventDefault();
            void navigateSide(tabId, activeSide, entry.path);
          } else if (entry) {
            e.preventDefault();
            paneHandle?.triggerRename();
          }
        }
        return;
      }

      if (e.key === "Backspace") {
        e.preventDefault();
        void goParentSide(tabId, activeSide);
      }
    },
    [isActive, runtime, toggleActiveSide, tabId, selectAll, navigateSide, goParentSide]
  );

  if (!tab || tab.type !== "transfer" || !runtime) {
    return null;
  }

  const meta = tab.meta as TransferTabMeta;
  const leftPercent = `${runtime.splitRatio * 100}%`;
  const rightPercent = `${(1 - runtime.splitRatio) * 100}%`;

  const computeDragStatusText = (targetSide: TransferSide): string | null => {
    if (!dragPayload || !dropHover || dropHover.side !== targetSide) return null;
    const count = dragPayload.entries.length;
    const dstSource = meta[targetSide].source;
    const target = formatSourceLocation(dstSource, dropHover.dir);
    if (dragPayload.side === targetSide) {
      return t("transfer.drag.move", { count, target });
    }
    const srcSource = meta[dragPayload.side].source;
    const dir = getCrossTransferDirection(srcSource, dstSource);
    if (dir === "upload") return t("transfer.drag.upload", { count, target });
    if (dir === "download") return t("transfer.drag.download", { count, target });
    return t("transfer.drag.copy", { count, target });
  };

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-testid="transfer-tab-root"
      data-layout={isHorizontal ? "horizontal" : "vertical"}
      onKeyDown={handleKeyDown}
      className="flex h-full w-full min-h-0 min-w-0 flex-col outline-none bg-background"
    >
      <div ref={panesRef} className={cn("flex flex-1 min-h-0 min-w-0", isHorizontal ? "flex-row" : "flex-col")}>
        <TransferPane
          ref={leftPaneRef}
          tabId={tabId}
          side="left"
          source={meta.left.source}
          otherSource={meta.right.source}
          otherDir={runtime.right.dir}
          runtime={runtime.left}
          isActiveSide={runtime.activeSide === "left"}
          onActivateSide={() => setActiveSide(tabId, "left")}
          onSwitcherOpenChange={handleSwitcherOpenChange}
          getDragPayload={getDragPayload}
          dropHighlightDir={dropHover?.side === "left" ? dropHover.dir : null}
          dragStatusText={computeDragStatusText("left")}
          onDragStartEntries={(entries) => handleDragStart("left", entries)}
          onDragEndEntries={handleDragEnd}
          onDragHoverTarget={(dir) => handleDragHover("left", dir)}
          onDragLeavePane={() => handleDragLeavePane("left")}
          onCrossSideTransfer={(srcSide, entries, targetDir, moveSource, clearClip) => {
            void handleCrossSideTransfer(srcSide, entries, targetDir, moveSource, clearClip);
          }}
          style={isHorizontal ? { width: leftPercent } : { height: leftPercent }}
        />

        {/* 可拖动分隔条（比例限制 25%–75%） */}
        <div
          role="separator"
          aria-orientation={isHorizontal ? "vertical" : "horizontal"}
          data-testid="transfer-split-divider"
          onMouseDown={handleDividerMouseDown}
          className={cn(
            "shrink-0 bg-border hover:bg-primary/50 transition-colors",
            isHorizontal ? "w-1 cursor-col-resize" : "h-1 cursor-row-resize"
          )}
        />

        <TransferPane
          ref={rightPaneRef}
          tabId={tabId}
          side="right"
          source={meta.right.source}
          otherSource={meta.left.source}
          otherDir={runtime.left.dir}
          runtime={runtime.right}
          isActiveSide={runtime.activeSide === "right"}
          onActivateSide={() => setActiveSide(tabId, "right")}
          onSwitcherOpenChange={handleSwitcherOpenChange}
          getDragPayload={getDragPayload}
          dropHighlightDir={dropHover?.side === "right" ? dropHover.dir : null}
          dragStatusText={computeDragStatusText("right")}
          onDragStartEntries={(entries) => handleDragStart("right", entries)}
          onDragEndEntries={handleDragEnd}
          onDragHoverTarget={(dir) => handleDragHover("right", dir)}
          onDragLeavePane={() => handleDragLeavePane("right")}
          onCrossSideTransfer={(srcSide, entries, targetDir, moveSource, clearClip) => {
            void handleCrossSideTransfer(srcSide, entries, targetDir, moveSource, clearClip);
          }}
          style={isHorizontal ? { width: rightPercent } : { height: rightPercent }}
        />
      </div>

      <TransferQueueBar tabId={tabId} />
      {conflictDialog}
    </div>
  );
}
