import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ArrowDown, ArrowUp, File, Folder, Loader2 } from "lucide-react";
import { Button, cn } from "@opskat/ui";
import { formatBytes, formatDate } from "@/components/terminal/file-manager/utils";
import { sortTransferEntries, type SortDir, type SortField, type TransferEntry } from "./providers";

export interface TransferFileTableProps {
  entries: TransferEntry[];
  loading: boolean;
  error: string | null;
  selectedKeys: string[];
  sortField: SortField;
  sortDir: SortDir;
  extraColumnLabelKey: string;
  showExtraColumn: boolean;
  ossTruncated: boolean;
  ossLoadingMore: boolean;
  onSort: (field: SortField) => void;
  onSelect: (key: string, mode: "single" | "toggle" | "range", orderedKeys: string[]) => void;
  onOpenDir: (path: string) => void;
  onRetry: () => void;
  onLoadMore: () => void;
}

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return null;
  return dir === "asc" ? (
    <ArrowUp className="inline-block h-3 w-3 ml-1 shrink-0" />
  ) : (
    <ArrowDown className="inline-block h-3 w-3 ml-1 shrink-0" />
  );
}

export function TransferFileTable({
  entries,
  loading,
  error,
  selectedKeys,
  sortField,
  sortDir,
  extraColumnLabelKey,
  showExtraColumn,
  ossTruncated,
  ossLoadingMore,
  onSort,
  onSelect,
  onOpenDir,
  onRetry,
  onLoadMore,
}: TransferFileTableProps) {
  const { t } = useTranslation();

  const sortedEntries = useMemo(() => sortTransferEntries(entries, sortField, sortDir), [entries, sortField, sortDir]);

  const orderedKeys = useMemo(() => sortedEntries.map((e) => e.path), [sortedEntries]);
  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  if (error) {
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

  return (
    <div className="flex flex-1 flex-col min-h-0 min-w-0 overflow-auto">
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
          {sortedEntries.length === 0 ? (
            <tr>
              <td colSpan={showExtraColumn ? 4 : 3} className="px-4 py-8 text-center text-xs text-muted-foreground">
                {t("transfer.status.emptyDir")}
              </td>
            </tr>
          ) : (
            sortedEntries.map((entry) => {
              const selected = selectedSet.has(entry.path);
              const extraText = entry.extra || (entry.isDir ? t("transfer.columns.folderType") : "—");
              return (
                <tr
                  key={entry.path}
                  data-testid="transfer-entry-row"
                  data-entry-path={entry.path}
                  data-entry-name={entry.name}
                  data-selected={selected ? "true" : "false"}
                  onClick={(e) => {
                    const mode = e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single";
                    onSelect(entry.path, mode, orderedKeys);
                  }}
                  onDoubleClick={() => {
                    if (entry.isDir) {
                      onOpenDir(entry.path);
                    }
                  }}
                  className={cn(
                    "cursor-pointer select-none border-b border-border/40",
                    selected ? "bg-primary/15 text-foreground" : "hover:bg-accent/40"
                  )}
                >
                  <td className="px-2.5 py-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {entry.isDir ? (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                      ) : (
                        <File className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{entry.name}</span>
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
