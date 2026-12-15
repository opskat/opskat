import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ArrowDown, ArrowUp, File, Folder, Loader2 } from "lucide-react";
import { Button, cn } from "@opskat/ui";
import { formatBytes, formatDate } from "@/components/terminal/file-manager/utils";
import { sortTransferEntries, type SortDir, type SortField, type TransferEntry } from "./providers";

export type InlineEditState = { mode: "rename"; entry: TransferEntry } | { mode: "newFolder" } | { mode: "newFile" };

export interface TransferFileTableProps {
  currentDir: string;
  entries: TransferEntry[];
  loading: boolean;
  error: string | null;
  selectedKeys: string[];
  cutKeys?: Set<string>;
  sortField: SortField;
  sortDir: SortDir;
  extraColumnLabelKey: string;
  showExtraColumn: boolean;
  ossTruncated: boolean;
  ossLoadingMore: boolean;
  inlineEdit: InlineEditState | null;
  dropHighlightDir?: string | null;
  isEntryMutable?: (entry: TransferEntry) => boolean;
  onSort: (field: SortField) => void;
  onSelect: (key: string, mode: "single" | "toggle" | "range", orderedKeys: string[]) => void;
  onOpenDir: (path: string) => void;
  onRetry: () => void;
  onLoadMore: () => void;
  onEntryContextMenu: (e: React.MouseEvent, entry: TransferEntry) => void;
  onBlankContextMenu: (e: React.MouseEvent) => void;
  onInlineCommit: (value: string) => void;
  onInlineCancel: () => void;
  onDragStartEntry?: (e: React.DragEvent, entry: TransferEntry) => void;
  onDragEndEntry?: () => void;
  onDragOverDir?: (e: React.DragEvent, targetDir: string, targetEntry?: TransferEntry) => void;
  onDragLeaveArea?: (e: React.DragEvent) => void;
  onDropOnDir?: (e: React.DragEvent, targetDir: string, targetEntry?: TransferEntry) => void;
}

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return null;
  return dir === "asc" ? (
    <ArrowUp className="inline-block h-3 w-3 ml-1 shrink-0" />
  ) : (
    <ArrowDown className="inline-block h-3 w-3 ml-1 shrink-0" />
  );
}

interface InlineNameInputProps {
  initialValue: string;
  isDir: boolean;
  placeholder?: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}

function InlineNameInput({ initialValue, isDir, placeholder, onCommit, onCancel }: InlineNameInputProps) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (initialValue) {
      const dot = isDir ? -1 : initialValue.lastIndexOf(".");
      el.setSelectionRange(0, dot > 0 ? dot : initialValue.length);
    }
  }, [initialValue, isDir]);

  const commit = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCommit(value);
  };

  const cancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      data-testid="transfer-inline-name-input"
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      }}
      onBlur={() => {
        cancel();
      }}
      className="h-6 w-full min-w-0 rounded border border-primary bg-background px-1.5 text-xs text-foreground outline-none"
    />
  );
}

export function TransferFileTable({
  currentDir,
  entries,
  loading,
  error,
  selectedKeys,
  cutKeys,
  sortField,
  sortDir,
  extraColumnLabelKey,
  showExtraColumn,
  ossTruncated,
  ossLoadingMore,
  inlineEdit,
  dropHighlightDir,
  isEntryMutable,
  onSort,
  onSelect,
  onOpenDir,
  onRetry,
  onLoadMore,
  onEntryContextMenu,
  onBlankContextMenu,
  onInlineCommit,
  onInlineCancel,
  onDragStartEntry,
  onDragEndEntry,
  onDragOverDir,
  onDragLeaveArea,
  onDropOnDir,
}: TransferFileTableProps) {
  const { t } = useTranslation();

  const sortedEntries = useMemo(() => sortTransferEntries(entries, sortField, sortDir), [entries, sortField, sortDir]);

  const orderedKeys = useMemo(() => sortedEntries.map((e) => e.path), [sortedEntries]);
  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  if (error && entries.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <AlertTriangle className="h-5 w-5 text-destructive" />
        <div className="max-w-md break-words text-xs text-destructive">{error}</div>
        <Button size="sm" variant="outline" onClick={onRetry}>
          {t("transfer.status.retry")}
        </Button>
      </div>
    );
  }

  if (loading && entries.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("transfer.status.loading")}</span>
      </div>
    );
  }

  const isCreating = inlineEdit?.mode === "newFolder" || inlineEdit?.mode === "newFile";
  const isAreaHighlighted = dropHighlightDir !== null && dropHighlightDir === currentDir;

  return (
    <div
      data-testid="transfer-file-table-area"
      className={cn(
        "flex flex-1 flex-col min-h-0 min-w-0 overflow-auto",
        isAreaHighlighted && "ring-1 ring-inset ring-primary/60 bg-primary/5"
      )}
      onContextMenu={(e) => {
        e.preventDefault();
        onBlankContextMenu(e);
      }}
      onDragOver={(e) => {
        onDragOverDir?.(e, currentDir);
      }}
      onDragLeave={(e) => {
        onDragLeaveArea?.(e);
      }}
      onDrop={(e) => {
        onDropOnDir?.(e, currentDir);
      }}
    >
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button size="sm" variant="outline" className="h-6 shrink-0 px-2 text-[11px]" onClick={onRetry}>
            {t("transfer.status.retry")}
          </Button>
        </div>
      )}
      <table className="w-full border-collapse text-xs">
        <thead className="sticky top-0 z-10 bg-muted/60 text-muted-foreground border-b border-border">
          <tr>
            <th className="px-2.5 py-1.5 text-left font-medium">
              <button
                type="button"
                data-testid="sort-header-name"
                className="inline-flex items-center hover:text-foreground"
                onClick={() => onSort("name")}
              >
                {t("transfer.columns.name")}
                <SortIcon active={sortField === "name"} dir={sortDir} />
              </button>
            </th>
            <th className="w-24 px-2.5 py-1.5 text-right font-medium">
              <button
                type="button"
                data-testid="sort-header-size"
                className="inline-flex items-center hover:text-foreground"
                onClick={() => onSort("size")}
              >
                {t("transfer.columns.size")}
                <SortIcon active={sortField === "size"} dir={sortDir} />
              </button>
            </th>
            <th className="w-28 px-2.5 py-1.5 text-right font-medium">
              <button
                type="button"
                data-testid="sort-header-modTime"
                className="inline-flex items-center hover:text-foreground"
                onClick={() => onSort("modTime")}
              >
                {t("transfer.columns.modTime")}
                <SortIcon active={sortField === "modTime"} dir={sortDir} />
              </button>
            </th>
            {showExtraColumn && (
              <th className="w-28 px-2.5 py-1.5 text-left font-medium" data-testid="transfer-extra-column-header">
                <button
                  type="button"
                  data-testid="sort-header-extra"
                  className="inline-flex items-center hover:text-foreground"
                  onClick={() => onSort("extra")}
                >
                  {t(extraColumnLabelKey)}
                  <SortIcon active={sortField === "extra"} dir={sortDir} />
                </button>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {isCreating && (
            <tr className="border-b border-border/40 bg-primary/10">
              <td className="px-2.5 py-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  {inlineEdit.mode === "newFolder" ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                  ) : (
                    <File className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <InlineNameInput
                    initialValue=""
                    isDir={inlineEdit.mode === "newFolder"}
                    placeholder={
                      inlineEdit.mode === "newFolder"
                        ? t("transfer.inline.folderPlaceholder")
                        : t("transfer.inline.filePlaceholder")
                    }
                    onCommit={onInlineCommit}
                    onCancel={onInlineCancel}
                  />
                </div>
              </td>
              <td className="px-2.5 py-1 text-right text-muted-foreground">—</td>
              <td className="px-2.5 py-1 text-right text-muted-foreground">—</td>
              {showExtraColumn && <td className="px-2.5 py-1 text-muted-foreground">—</td>}
            </tr>
          )}

          {sortedEntries.length === 0 && !isCreating ? (
            <tr>
              <td colSpan={showExtraColumn ? 4 : 3} className="px-4 py-8 text-center text-xs text-muted-foreground">
                {t("transfer.status.emptyDir")}
              </td>
            </tr>
          ) : (
            sortedEntries.map((entry) => {
              const selected = selectedSet.has(entry.path);
              const isRenaming = inlineEdit?.mode === "rename" && inlineEdit.entry.path === entry.path;
              const isCut = cutKeys?.has(entry.path) ?? false;
              const canDrag = !isRenaming && (isEntryMutable ? isEntryMutable(entry) : !entry.isBucket);
              const isRowDropHighlighted = entry.isDir && dropHighlightDir === entry.path;
              const extraText = entry.extra || (entry.isDir ? t("transfer.columns.folderType") : "—");
              return (
                <tr
                  key={entry.path}
                  data-testid="transfer-entry-row"
                  data-entry-path={entry.path}
                  data-entry-name={entry.name}
                  data-selected={selected ? "true" : "false"}
                  draggable={canDrag}
                  onDragStart={(e) => {
                    if (!canDrag) {
                      e.preventDefault();
                      return;
                    }
                    onDragStartEntry?.(e, entry);
                  }}
                  onDragEnd={() => {
                    onDragEndEntry?.();
                  }}
                  onDragOver={(e) => {
                    if (entry.isDir) {
                      e.stopPropagation();
                      onDragOverDir?.(e, entry.path, entry);
                    }
                  }}
                  onDrop={(e) => {
                    if (entry.isDir) {
                      e.stopPropagation();
                      onDropOnDir?.(e, entry.path, entry);
                    }
                  }}
                  onClick={(e) => {
                    if (isRenaming) return;
                    const mode = e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single";
                    onSelect(entry.path, mode, orderedKeys);
                  }}
                  onDoubleClick={() => {
                    if (isRenaming) return;
                    if (entry.isDir) {
                      onOpenDir(entry.path);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onEntryContextMenu(e, entry);
                  }}
                  className={cn(
                    "cursor-pointer select-none border-b border-border/40",
                    selected ? "bg-primary/15 text-foreground" : "hover:bg-accent/40",
                    isCut && "opacity-50",
                    isRowDropHighlighted && "ring-1 ring-inset ring-primary bg-primary/20"
                  )}
                >
                  <td className="px-2.5 py-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {entry.isDir ? (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                      ) : (
                        <File className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      {isRenaming ? (
                        <InlineNameInput
                          initialValue={entry.name}
                          isDir={entry.isDir}
                          onCommit={onInlineCommit}
                          onCancel={onInlineCancel}
                        />
                      ) : (
                        <span className="truncate">{entry.name}</span>
                      )}
                    </div>
                  </td>
                  <td className="px-2.5 py-1.5 text-right tabular-nums text-muted-foreground">
                    {entry.isDir ? "—" : formatBytes(entry.size)}
                  </td>
                  <td className="px-2.5 py-1.5 text-right tabular-nums text-muted-foreground">
                    {entry.modTime > 0 ? formatDate(entry.modTime) : "—"}
                  </td>
                  {showExtraColumn && <td className="px-2.5 py-1.5 text-muted-foreground truncate">{extraText}</td>}
                </tr>
              );
            })
          )}
        </tbody>
      </table>

      {ossTruncated && (
        <div className="flex justify-center border-t border-border/60 py-2">
          <Button size="sm" variant="ghost" disabled={ossLoadingMore} onClick={onLoadMore}>
            {ossLoadingMore ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                {t("transfer.status.loading")}
              </>
            ) : (
              t("transfer.status.loadMore")
            )}
          </Button>
        </div>
      )}
    </div>
  );
}
