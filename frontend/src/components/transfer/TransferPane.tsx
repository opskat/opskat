import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ArrowUp, FolderTree, Home, Loader2, RefreshCw, Unplug } from "lucide-react";
import { Button, Input, cn } from "@opskat/ui";
import type { TransferSource } from "@/stores/tabStore";
import { useTransferStore, type TransferSideRuntime } from "@/stores/transferStore";
import { getTransferProvider, type TransferSide } from "./providers";
import { SourceSwitcher } from "./SourceSwitcher";
import { TransferFolderTree } from "./TransferFolderTree";
import { TransferFileTable } from "./TransferFileTable";

const TREE_WIDE_THRESHOLD_PX = 440;
const EXTRA_COLUMN_THRESHOLD_PX = 680;

export interface TransferPaneProps {
  tabId: string;
  side: TransferSide;
  source: TransferSource;
  otherSource: TransferSource;
  runtime: TransferSideRuntime;
  isActiveSide: boolean;
  onActivateSide: () => void;
  onSwitcherOpenChange: (open: boolean) => void;
  style?: React.CSSProperties;
}

export function TransferPane({
  tabId,
  side,
  source,
  otherSource,
  runtime,
  isActiveSide,
  onActivateSide,
  onSwitcherOpenChange,
  style,
}: TransferPaneProps) {
  const { t } = useTranslation();
  const paneRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState<number>(700);
  const [pathDraft, setPathDraft] = useState(runtime.dir);
  const [editingPath, setEditingPath] = useState(false);

  const treeWideVisible = useTransferStore((s) => s.treeWideVisible);
  const treeNarrowVisible = useTransferStore((s) => s.treeNarrowVisible);
  const treeWidth = useTransferStore((s) => s.treeWidth);
  const treeHeight = useTransferStore((s) => s.treeHeight);
  const toggleTreeVisible = useTransferStore((s) => s.toggleTreeVisible);
  const switchSource = useTransferStore((s) => s.switchSource);
  const reconnectSide = useTransferStore((s) => s.reconnectSide);
  const navigateSide = useTransferStore((s) => s.navigateSide);
  const goHomeSide = useTransferStore((s) => s.goHomeSide);
  const goParentSide = useTransferStore((s) => s.goParentSide);
  const refreshSide = useTransferStore((s) => s.refreshSide);
  const loadMoreSide = useTransferStore((s) => s.loadMoreSide);
  const setSort = useTransferStore((s) => s.setSort);
  const selectEntry = useTransferStore((s) => s.selectEntry);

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

  const isWideTree = paneWidth >= TREE_WIDE_THRESHOLD_PX;
  const treeVisible = isWideTree ? treeWideVisible : treeNarrowVisible;
  const showExtraColumn = paneWidth >= EXTRA_COLUMN_THRESHOLD_PX;

  const provider = source.kind === "empty" ? null : getTransferProvider(source.kind);
  const canGoParent = provider ? provider.getParentPath(runtime.dir) !== null : false;

  const handleSelectSource = useCallback(
    (next: TransferSource) => {
      void switchSource(tabId, side, next);
    },
    [switchSource, tabId, side]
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

  return (
    <div
      ref={paneRef}
      data-testid={`transfer-pane-${side}`}
      data-active-side={isActiveSide ? "true" : "false"}
      onMouseDown={onActivateSide}
      style={style}
      className={cn(
        "relative flex flex-col min-w-0 min-h-0 overflow-hidden bg-background",
        "border-t-2",
        isActiveSide ? "border-t-primary" : "border-t-transparent"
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
                  onNavigate={(dir) => void navigateSide(tabId, side, dir)}
                  className="h-full w-full"
                />
              </div>
            )}

            <TransferFileTable
              entries={runtime.entries}
              loading={runtime.loading}
              error={runtime.error}
              selectedKeys={runtime.selectedKeys}
              sortField={runtime.sortField}
              sortDir={runtime.sortDir}
              extraColumnLabelKey={provider?.extraColumnLabelKey ?? "transfer.columns.localType"}
              showExtraColumn={showExtraColumn}
              ossTruncated={runtime.ossTruncated}
              ossLoadingMore={runtime.ossLoadingMore}
              onSort={(field) => setSort(tabId, side, field)}
              onSelect={(key, mode, orderedKeys) => selectEntry(tabId, side, key, mode, orderedKeys)}
              onOpenDir={(path) => void navigateSide(tabId, side, path)}
              onRetry={() => void refreshSide(tabId, side)}
              onLoadMore={() => void loadMoreSide(tabId, side)}
            />
          </div>

          {/* 状态栏 */}
          <div
            data-testid="transfer-status-bar"
            className="flex items-center justify-between border-t border-border bg-muted/20 px-2.5 py-1 text-[11px] text-muted-foreground"
          >
            <span>{t("transfer.status.itemCount", { count: runtime.entries.length })}</span>
            {runtime.selectedKeys.length > 0 && (
              <span>{t("transfer.status.selectedCount", { count: runtime.selectedKeys.length })}</span>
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
    </div>
  );
}
