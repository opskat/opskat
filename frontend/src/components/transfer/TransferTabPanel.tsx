import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@opskat/ui";
import { useTabStore, type TransferTabMeta } from "@/stores/tabStore";
import { useTransferStore } from "@/stores/transferStore";
import { TransferPane, type TransferPaneHandle } from "./TransferPane";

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
  const rootRef = useRef<HTMLDivElement>(null);
  const leftPaneRef = useRef<TransferPaneHandle>(null);
  const rightPaneRef = useRef<TransferPaneHandle>(null);
  const [containerWidth, setContainerWidth] = useState<number>(1200);
  const openSwitcherCountRef = useRef(0);

  const tab = useTabStore((s) => s.tabs.find((t) => t.id === tabId));
  const runtime = useTransferStore((s) => s.tabs[tabId]);
  const activateTab = useTransferStore((s) => s.activateTab);
  const setActiveSide = useTransferStore((s) => s.setActiveSide);
  const toggleActiveSide = useTransferStore((s) => s.toggleActiveSide);
  const setSplitRatio = useTransferStore((s) => s.setSplitRatio);
  const navigateSide = useTransferStore((s) => s.navigateSide);
  const goParentSide = useTransferStore((s) => s.goParentSide);
  const selectAll = useTransferStore((s) => s.selectAll);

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
      const el = rootRef.current;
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

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-testid="transfer-tab-root"
      data-layout={isHorizontal ? "horizontal" : "vertical"}
      onKeyDown={handleKeyDown}
      className={cn(
        "flex h-full w-full min-h-0 min-w-0 outline-none bg-background",
        isHorizontal ? "flex-row" : "flex-col"
      )}
    >
      <TransferPane
        ref={leftPaneRef}
        tabId={tabId}
        side="left"
        source={meta.left.source}
        otherSource={meta.right.source}
        runtime={runtime.left}
        isActiveSide={runtime.activeSide === "left"}
        onActivateSide={() => setActiveSide(tabId, "left")}
        onSwitcherOpenChange={handleSwitcherOpenChange}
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
        runtime={runtime.right}
        isActiveSide={runtime.activeSide === "right"}
        onActivateSide={() => setActiveSide(tabId, "right")}
        onSwitcherOpenChange={handleSwitcherOpenChange}
        style={isHorizontal ? { width: rightPercent } : { height: rightPercent }}
      />
    </div>
  );
}
