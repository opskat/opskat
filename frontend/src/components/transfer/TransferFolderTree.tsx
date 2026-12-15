import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronDown, ChevronRight, Folder, FolderOpen, Loader2 } from "lucide-react";
import { cn } from "@opskat/ui";
import { errorMessage } from "@/lib/errorMessage";
import type { TransferSource } from "@/stores/tabStore";
import { getTransferProvider, type TransferEntry } from "./providers";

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

export function TransferFolderTree({
  source,
  sessionId,
  currentDir,
  onNavigate,
  dropHighlightDir,
  onDragOverDir,
  onDragLeaveArea,
  onDropOnDir,
  className,
}: TransferFolderTreeProps) {
  const { t } = useTranslation();
  const [nodes, setNodes] = useState<Record<string, TreeNodeState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const sourceKey = sourceIdentity(source, sessionId);
  const lastSourceKeyRef = useRef(sourceKey);

  const provider = source.kind === "empty" ? null : getTransferProvider(source.kind);
  const rootPath = provider ? provider.getRootPath(currentDir) : "/";

  const loadChildren = useCallback(
    async (dirPath: string) => {
      if (!provider || source.kind === "empty") return;
      if (source.kind === "ssh" && !sessionId) return;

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

  // 来源或会话变化时重置树状态并加载根层
  useEffect(() => {
    if (lastSourceKeyRef.current !== sourceKey) {
      lastSourceKeyRef.current = sourceKey;
      setNodes({});
      setExpanded(new Set([rootPath]));
    }
    if (source.kind === "empty") return;
    if (source.kind === "ssh" && !sessionId) return;
    setExpanded((prev) => {
      if (prev.has(rootPath)) return prev;
      const next = new Set(prev);
      next.add(rootPath);
      return next;
    });
    void loadChildren(rootPath);
  }, [sourceKey, rootPath, source.kind, sessionId, loadChildren]);

  const toggleNode = (dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        const existing = nodes[dirPath];
        if (!existing?.loaded && !existing?.loading) {
          void loadChildren(dirPath);
        }
      }
      return next;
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
      const isCurrent = currentDir === child.path;
      const isDropHighlighted = dropHighlightDir === child.path;
      return (
        <div key={child.path}>
          <div
            data-testid="transfer-tree-node"
            data-tree-path={child.path}
            className={cn(
              "flex items-center gap-1 py-1 pr-2 text-xs cursor-pointer select-none rounded-sm",
              isCurrent ? "bg-accent text-accent-foreground font-medium" : "hover:bg-accent/50",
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
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-primary" />
            ) : (
              <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
            )}
            <span className="truncate">{child.name}</span>
          </div>
          {renderSubtree(child.path, depth + 1)}
        </div>
      );
    });
  };

  const rootExpanded = expanded.has(rootPath);
  const rootLabel = rootPath === "" ? t("transfer.tree.drives") : t(provider.treeRootLabelKey);
  const isRootDropHighlighted = dropHighlightDir === rootPath && rootPath !== "";

  return (
    <div
      data-testid="transfer-folder-tree"
      className={cn("overflow-auto bg-muted/20 p-1 text-xs", className)}
      onDragLeave={(e) => onDragLeaveArea?.(e)}
    >
      <div
        data-testid="transfer-tree-root"
        className={cn(
          "flex items-center gap-1 rounded-sm px-1.5 py-1 cursor-pointer select-none",
          currentDir === rootPath ? "bg-accent text-accent-foreground font-medium" : "hover:bg-accent/50",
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
        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="truncate">{rootLabel}</span>
      </div>
      {renderSubtree(rootPath, 1)}
    </div>
  );
}
