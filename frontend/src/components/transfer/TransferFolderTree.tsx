import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronDown, ChevronRight, Folder, FolderOpen, Loader2 } from "lucide-react";
import { cn } from "@opskat/ui";
import { errorMessage } from "@/lib/errorMessage";
import { addExpandedPath, folderRevealPaths } from "@/lib/sftpDirTree";
import type { TransferSource } from "@/stores/tabStore";
import { getTransferProvider, type TransferEntry, type TransferSourceProvider } from "./providers";

interface TreeNodeState {
  children: TransferEntry[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

export interface TransferFolderTreeProps {
  source: TransferSource;
  sessionId: string | null;
  currentDir: string;
  /** 该侧已就绪（已连接且目录已解析）时才主动拉取祖先层，避免未就绪或初始目录报错时发无效请求。 */
  ready?: boolean;
  onNavigate: (dir: string) => void;
  dropHighlightDir?: string | null;
  onDragOverDir?: (e: React.DragEvent, targetDir: string, targetEntry?: TransferEntry) => void;
  onDragLeaveArea?: (e: React.DragEvent) => void;
  onDropOnDir?: (e: React.DragEvent, targetDir: string, targetEntry?: TransferEntry) => void;
  className?: string;
}

function sourceIdentity(source: TransferSource, sessionId: string | null): string {
  if (source.kind === "local") return "local";
  if (source.kind === "empty") return "empty";
  if (source.kind === "ssh") return `ssh:${source.assetId}:${sessionId ?? ""}`;
  return `oss:${source.assetId}`;
}

/**
 * 计算定位当前目录时需要展开的祖先链（自顶向下，不含当前目录自身）。
 * POSIX / SSH / 对象存储直接复用侧栏目录树的 folderRevealPaths；Windows 盘符根走 provider.getParentPath。
 */
function getRevealPaths(provider: TransferSourceProvider, rootPath: string, currentDir: string): string[] {
  if (!currentDir || currentDir === rootPath) return [rootPath];
  if (rootPath === "/" && currentDir.startsWith("/")) {
    return folderRevealPaths(currentDir);
  }
  const ancestors: string[] = [];
  const seen = new Set<string>();
  let cursor = provider.getParentPath(currentDir);
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    ancestors.push(cursor);
    if (cursor === rootPath) break;
    cursor = provider.getParentPath(cursor);
  }
  if (ancestors[ancestors.length - 1] !== rootPath) {
    ancestors.push(rootPath);
  }
  return ancestors.reverse();
}

export function TransferFolderTree({
  source,
  sessionId,
  currentDir,
  ready = true,
  onNavigate,
  dropHighlightDir,
  onDragOverDir,
  onDragLeaveArea,
  onDropOnDir,
  className,
}: TransferFolderTreeProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const generationRef = useRef(0);
  const layerRequestRef = useRef(new Map<string, number>());
  const revealedKeyRef = useRef<string | null>(null);
  const revealRefetchRef = useRef<{ key: string; layers: Set<string> }>({ key: "", layers: new Set() });

  const sourceKey = sourceIdentity(source, sessionId);
  const provider = source.kind === "empty" ? null : getTransferProvider(source.kind);
  const rootPath = provider ? provider.getRootPath(currentDir) : "/";
  const normalizedCurrentDir = useMemo(() => {
    if (!provider) return currentDir;
    return currentDir ? provider.normalizePath(rootPath, currentDir) : rootPath;
  }, [provider, rootPath, currentDir]);

  const revealPaths = useMemo(
    () => (provider ? getRevealPaths(provider, rootPath, normalizedCurrentDir) : [rootPath]),
    [provider, rootPath, normalizedCurrentDir]
  );

  const [nodes, setNodes] = useState<Record<string, TreeNodeState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(revealPaths));
  const [prevScope, setPrevScope] = useState({ sourceKey, rootPath, currentDir: normalizedCurrentDir });

  // 来源、根路径或当前目录变化时，渲染期同步展开集合（与侧栏 useFileManagerDirectory 一致：只增不减）。
  if (prevScope.sourceKey !== sourceKey || prevScope.rootPath !== rootPath) {
    setPrevScope({ sourceKey, rootPath, currentDir: normalizedCurrentDir });
    setNodes({});
    setExpanded(new Set(revealPaths));
  } else if (prevScope.currentDir !== normalizedCurrentDir) {
    setPrevScope({ sourceKey, rootPath, currentDir: normalizedCurrentDir });
    let next = expanded;
    for (const path of revealPaths) {
      if (!next.has(path)) next = addExpandedPath(next, path);
    }
    if (next !== expanded) setExpanded(next);
  }

  // 来源或根路径切换时递增代数并清空滚动/重拉记录，丢弃切换前在途的响应。
  useEffect(() => {
    generationRef.current += 1;
    layerRequestRef.current.clear();
    revealedKeyRef.current = null;
    revealRefetchRef.current = { key: "", layers: new Set() };
  }, [sourceKey, rootPath]);

  const loadChildren = useCallback(
    async (dirPath: string) => {
      if (!provider || source.kind === "empty") return;
      if (source.kind === "ssh" && !sessionId) return;

      const gen = generationRef.current;
      const reqId = (layerRequestRef.current.get(dirPath) ?? 0) + 1;
      layerRequestRef.current.set(dirPath, reqId);

      setNodes((prev) => ({
        ...prev,
        [dirPath]: {
          children: prev[dirPath]?.children ?? [],
          loaded: prev[dirPath]?.loaded ?? false,
          loading: true,
          error: null,
        },
      }));

      try {
        const subdirs = await provider.listSubdirs({ source, sessionId }, dirPath);
        if (generationRef.current !== gen || layerRequestRef.current.get(dirPath) !== reqId) return;
        setNodes((prev) => ({
          ...prev,
          [dirPath]: {
            children: subdirs,
            loaded: true,
            loading: false,
            error: null,
          },
        }));
      } catch (err) {
        if (generationRef.current !== gen || layerRequestRef.current.get(dirPath) !== reqId) return;
        setNodes((prev) => ({
          ...prev,
          [dirPath]: {
            children: prev[dirPath]?.children ?? [],
            loaded: false,
            loading: false,
            error: errorMessage(err),
          },
        }));
      }
    },
    [provider, source, sessionId]
  );

  // 并行拉取定位当前目录所需的缺失祖先层，并补拉已缓存但不含目标子目录的过期祖先层。
  useEffect(() => {
    if (!ready || !provider || source.kind === "empty") return;
    if (source.kind === "ssh" && !sessionId) return;

    const pending = new Set<string>();
    for (const path of revealPaths) {
      if (!nodes[path]) pending.add(path);
    }

    const revealKey = `${sourceKey}\0${normalizedCurrentDir}`;
    const checked = revealRefetchRef.current;
    if (checked.key !== revealKey) {
      checked.key = revealKey;
      checked.layers.clear();
    }

    if (normalizedCurrentDir !== rootPath) {
      for (let i = 0; i < revealPaths.length; i++) {
        const parent = revealPaths[i];
        const expectedChild = i + 1 < revealPaths.length ? revealPaths[i + 1] : normalizedCurrentDir;
        const node = nodes[parent];
        if (
          node?.loaded &&
          !node.loading &&
          !node.children.some((child) => child.path === expectedChild) &&
          !checked.layers.has(parent)
        ) {
          checked.layers.add(parent);
          pending.add(parent);
        }
      }
    }

    for (const path of pending) {
      void loadChildren(path);
    }
  }, [
    ready,
    provider,
    source.kind,
    sessionId,
    sourceKey,
    rootPath,
    normalizedCurrentDir,
    revealPaths,
    nodes,
    loadChildren,
  ]);

  // 当前目录行一出现就滚到可见（已可见时 nearest 不滚动）；同一个当前目录只滚一次。
  // 注意：新版 Chromium 的 scrollIntoView 返回 Promise，effect 回调必须使用花括号体。
  useEffect(() => {
    if (!ready) return;
    const revealKey = `${sourceKey}\0${normalizedCurrentDir}`;
    if (revealedKeyRef.current === revealKey) return;
    const row = containerRef.current?.querySelector<HTMLElement>('[data-tree-current="true"]');
    if (!row) return;
    revealedKeyRef.current = revealKey;
    row.scrollIntoView?.({ block: "nearest" });
  }, [ready, sourceKey, normalizedCurrentDir, nodes, expanded]);

  const toggleNode = (dirPath: string) => {
    setExpanded((prev) => {
      if (prev.has(dirPath)) {
        const next = new Set(prev);
        next.delete(dirPath);
        return next;
      }
      const existing = nodes[dirPath];
      if (!existing?.loaded && !existing?.loading) {
        void loadChildren(dirPath);
      }
      return addExpandedPath(prev, dirPath);
    });
  };

  if (!provider) return null;

  const renderSubtree = (dirPath: string, depth: number) => {
    const node = nodes[dirPath];
    if (!expanded.has(dirPath)) return null;

    if (node?.loading && !node.loaded) {
      return (
        <div
          className="flex items-center gap-1.5 py-1 text-[11px] text-muted-foreground"
          style={{ paddingLeft: `${12 + depth * 12}px` }}
        >
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>{t("transfer.status.loading")}</span>
        </div>
      );
    }

    if (node?.error) {
      return (
        <div
          className="flex items-center gap-1.5 py-1 text-[11px] text-destructive"
          style={{ paddingLeft: `${12 + depth * 12}px` }}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          <span className="truncate">{t("transfer.tree.loadFailed")}</span>
          <button type="button" className="underline hover:text-foreground" onClick={() => void loadChildren(dirPath)}>
            {t("transfer.status.retry")}
          </button>
        </div>
      );
    }

    const children = node?.children ?? [];
    if (node?.loaded && children.length === 0) {
      return (
        <div className="py-1 text-[11px] text-muted-foreground" style={{ paddingLeft: `${12 + depth * 12}px` }}>
          {t("transfer.tree.empty")}
        </div>
      );
    }

    return children.map((child) => {
      const isExpanded = expanded.has(child.path);
      const isCurrent = normalizedCurrentDir === child.path;
      const isDropHighlighted = dropHighlightDir === child.path;
      return (
        <div key={child.path}>
          <div
            data-testid="transfer-tree-node"
            data-tree-path={child.path}
            data-tree-current={isCurrent ? "true" : undefined}
            role="treeitem"
            aria-expanded={isExpanded}
            aria-selected={isCurrent}
            className={cn(
              "flex items-center gap-1 py-1 pr-2 text-xs cursor-pointer select-none rounded-sm",
              isCurrent ? "bg-primary/15 font-medium text-primary" : "hover:bg-muted/50",
              isDropHighlighted && "ring-1 ring-inset ring-primary bg-primary/20"
            )}
            style={{ paddingLeft: `${6 + depth * 12}px` }}
            onClick={() => onNavigate(child.path)}
            onDragOver={(e) => {
              e.stopPropagation();
              onDragOverDir?.(e, child.path, child);
            }}
            onDrop={(e) => {
              e.stopPropagation();
              onDropOnDir?.(e, child.path, child);
            }}
          >
            <button
              type="button"
              aria-label={isExpanded ? "collapse" : "expand"}
              className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
              onClick={(e) => {
                e.stopPropagation();
                toggleNode(child.path);
              }}
            >
              {isExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </button>
            {isExpanded ? (
              <FolderOpen className={cn("h-3.5 w-3.5 shrink-0", isCurrent ? "text-primary" : "text-primary/70")} />
            ) : (
              <Folder className={cn("h-3.5 w-3.5 shrink-0", isCurrent ? "text-primary" : "text-primary/70")} />
            )}
            <span className="truncate">{child.name}</span>
          </div>
          {renderSubtree(child.path, depth + 1)}
        </div>
      );
    });
  };

  const rootExpanded = expanded.has(rootPath);
  const isRootCurrent = ready && normalizedCurrentDir === rootPath;
  const rootLabel = rootPath === "" ? t("transfer.tree.drives") : t(provider.treeRootLabelKey);
  const isRootDropHighlighted = dropHighlightDir === rootPath && rootPath !== "";

  return (
    <div
      ref={containerRef}
      data-testid="transfer-folder-tree"
      role="tree"
      className={cn("overflow-auto bg-muted/20 p-1 text-xs", className)}
      onDragLeave={(e) => onDragLeaveArea?.(e)}
    >
      <div
        data-testid="transfer-tree-root"
        data-tree-path={rootPath}
        data-tree-current={isRootCurrent ? "true" : undefined}
        role="treeitem"
        aria-expanded={rootExpanded}
        aria-selected={isRootCurrent}
        className={cn(
          "flex items-center gap-1 rounded-sm px-1.5 py-1 cursor-pointer select-none",
          isRootCurrent ? "bg-primary/15 font-medium text-primary" : "hover:bg-muted/50",
          isRootDropHighlighted && "ring-1 ring-inset ring-primary bg-primary/20"
        )}
        onClick={() => onNavigate(rootPath)}
        onDragOver={(e) => {
          e.stopPropagation();
          onDragOverDir?.(e, rootPath);
        }}
        onDrop={(e) => {
          e.stopPropagation();
          onDropOnDir?.(e, rootPath);
        }}
      >
        <button
          type="button"
          className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
          onClick={(e) => {
            e.stopPropagation();
            toggleNode(rootPath);
          }}
        >
          {rootExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </button>
        <FolderOpen className={cn("h-3.5 w-3.5 shrink-0", isRootCurrent ? "text-primary" : "text-primary/70")} />
        <span className="truncate">{rootLabel}</span>
      </div>
      {renderSubtree(rootPath, 1)}
    </div>
  );
}
