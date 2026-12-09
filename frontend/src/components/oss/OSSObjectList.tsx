import { createElement, memo, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Checkbox } from "@opskat/ui";
import { Folder, Download } from "lucide-react";
import type { oss_svc } from "../../../wailsjs/go/models";
import { notifyCopied } from "@/lib/notify";
import { prefixLeafName } from "@/lib/ossPrefixTree";
import { formatBytes } from "@/lib/formatBytes";
import { typeIcon, typeIconColor } from "@/lib/objectContentType";
import { OSSObjectCollectionFrame } from "./OSSObjectCollectionFrame";
import { errorMessage } from "@/lib/errorMessage";

export interface OSSObjectListProps {
  prefixes: string[];
  objects: oss_svc.ObjectItem[];
  selection: Set<string>;
  loading: boolean;
  /** Why the listing failed (null when it didn't); shown with `onRetry` instead of the empty folder. */
  error: string | null;
  onRetry: () => void;
  loadingPage: boolean;
  truncated: boolean;
  onNavigatePrefix: (prefix: string) => void;
  onToggleSelect: (key: string) => void;
  onScrollNearBottom: () => void;
  onDownload?: (key: string) => void;
  onDownloadFolder?: (prefix: string) => void;
  focusedKey?: string | null;
  onFocusObject?: (key: string) => void;
}

/**
 * Shared by every row, with a stable identity: the parent passes inline callbacks and a fresh
 * selection Set on every toggle, so rows read them through here instead of as props — otherwise
 * checking one object would re-render every row (742 ms at 5000 objects in WebKit).
 */
interface RowHandlers {
  navigatePrefix: (prefix: string) => void;
  toggleSelect: (key: string) => void;
  focusObject: (key: string) => void;
  download?: (key: string) => void;
  downloadFolder?: (prefix: string) => void;
  /** See OSSObjectList's copy rule; returns false when there is nothing to copy. */
  copyKeys: (focusedFallback: string | null) => boolean;
  downloadLabel: string;
}

const rowClassName =
  "group cursor-pointer outline-none hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/45";
const downloadButtonClassName =
  "cursor-pointer rounded-sm p-0.5 opacity-0 outline-none group-hover:opacity-100 focus:opacity-100 focus-visible:ring-1 focus-visible:ring-ring/45";

const isCopyKey = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c";

export function OSSObjectList({
  prefixes,
  objects,
  selection,
  loading,
  error,
  onRetry,
  loadingPage,
  truncated,
  onNavigatePrefix,
  onToggleSelect,
  onScrollNearBottom,
  onDownload,
  onDownloadFolder,
  focusedKey,
  onFocusObject,
}: OSSObjectListProps) {
  const { t } = useTranslation();

  const latest = useRef({
    objects,
    selection,
    onNavigatePrefix,
    onToggleSelect,
    onFocusObject,
    onDownload,
    onDownloadFolder,
  });
  useLayoutEffect(() => {
    latest.current = {
      objects,
      selection,
      onNavigatePrefix,
      onToggleSelect,
      onFocusObject,
      onDownload,
      onDownloadFolder,
    };
  }, [objects, selection, onNavigatePrefix, onToggleSelect, onFocusObject, onDownload, onDownloadFolder]);

  const hasDownload = onDownload != null;
  const hasDownloadFolder = onDownloadFolder != null;
  const handlers = useMemo<RowHandlers>(
    () => ({
      navigatePrefix: (prefix) => latest.current.onNavigatePrefix(prefix),
      toggleSelect: (key) => latest.current.onToggleSelect(key),
      focusObject: (key) => latest.current.onFocusObject?.(key),
      download: hasDownload ? (key) => latest.current.onDownload?.(key) : undefined,
      downloadFolder: hasDownloadFolder ? (prefix) => latest.current.onDownloadFolder?.(prefix) : undefined,
      // Ctrl/Cmd+C on the list copies the checked objects, or the row under the cursor when
      // nothing is checked. Returns false when there is nothing to copy, so the caller leaves
      // the key to the browser.
      copyKeys: (focusedFallback) => {
        const textSelection = window.getSelection();
        if (textSelection && !textSelection.isCollapsed && textSelection.toString().length > 0) return false;
        const { objects: current, selection: checked } = latest.current;
        const keys =
          checked.size > 0
            ? current.filter((o) => checked.has(o.key)).map((o) => o.key)
            : focusedFallback != null
              ? [focusedFallback]
              : [];
        if (keys.length === 0) return false;
        void navigator.clipboard
          .writeText(keys.join("\n"))
          .then(() => notifyCopied(t("oss.keyCopied")))
          .catch((e) => toast.error(errorMessage(e)));
        return true;
      },
      downloadLabel: t("oss.transfer.download"),
    }),
    [hasDownload, hasDownloadFolder, t]
  );

  return (
    <OSSObjectCollectionFrame
      className="min-h-0 flex-1 overflow-auto"
      empty={prefixes.length === 0 && objects.length === 0}
      loading={loading}
      error={error}
      onRetry={onRetry}
      loadingPage={loadingPage}
      truncated={truncated}
      testIdPrefix="oss-list"
      collectionTestId="oss-object-list"
      onScrollNearBottom={onScrollNearBottom}
    >
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-muted/30 text-left text-muted-foreground">
          <tr>
            <th className="w-6 px-2 py-1" />
            <th className="px-2 py-1">{t("oss.browser.colName")}</th>
            <th className="px-2 py-1">{t("oss.browser.colSize")}</th>
            <th className="px-2 py-1">{t("oss.browser.colStorageClass")}</th>
            <th className="px-2 py-1">{t("oss.browser.colModified")}</th>
            <th className="w-8 px-2 py-1" />
          </tr>
        </thead>
        <tbody>
          {prefixes.map((p) => (
            <FolderRow key={p} prefix={p} h={handlers} />
          ))}
          {objects.map((o) => (
            <ObjectRow
              key={o.key}
              object={o}
              selected={selection.has(o.key)}
              focused={o.key === focusedKey}
              h={handlers}
            />
          ))}
        </tbody>
      </table>
    </OSSObjectCollectionFrame>
  );
}

const FolderRow = memo(function FolderRow({ prefix, h }: { prefix: string; h: RowHandlers }) {
  const { downloadFolder } = h;
  return (
    <tr
      className={rowClassName}
      role="button"
      tabIndex={0}
      onDoubleClick={() => h.navigatePrefix(prefix)}
      onKeyDown={(e) => {
        if (e.key === "Enter") h.navigatePrefix(prefix);
        // A folder row has no key of its own, but the list's checked objects still copy.
        if (isCopyKey(e) && h.copyKeys(null)) e.preventDefault();
      }}
      data-testid={`oss-folder-${prefix}`}
    >
      <td className="px-2 py-1" />
      <td className="px-2 py-1">
        <span className="flex items-center gap-1">
          <Folder className="size-3 text-warning" />
          {prefixLeafName(prefix)}
        </span>
      </td>
      <td className="px-2 py-1 text-muted-foreground">—</td>
      <td className="px-2 py-1 text-muted-foreground">—</td>
      <td className="px-2 py-1 text-muted-foreground">—</td>
      <td className="px-2 py-1 text-right">
        {downloadFolder && (
          <button
            type="button"
            className={downloadButtonClassName}
            onClick={() => downloadFolder(prefix)}
            // The row itself opens the folder on double-click / Enter; the button must not.
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            title={h.downloadLabel}
            data-testid={`oss-download-${prefix}`}
          >
            <Download className="size-3" />
          </button>
        )}
      </td>
    </tr>
  );
});

const ObjectRow = memo(function ObjectRow({
  object: o,
  selected,
  focused,
  h,
}: {
  object: oss_svc.ObjectItem;
  selected: boolean;
  focused: boolean;
  h: RowHandlers;
}) {
  const { download } = h;
  return (
    <tr
      className={`${rowClassName} ${focused ? "bg-accent" : ""}`}
      role="button"
      tabIndex={0}
      onClick={() => h.focusObject(o.key)}
      onKeyDown={(e) => {
        if (e.key === "Enter") h.focusObject(o.key);
        if (isCopyKey(e) && h.copyKeys(o.key)) e.preventDefault();
      }}
      data-testid={`oss-object-${o.key}`}
    >
      <td className="px-2 py-1" onClick={(e) => e.stopPropagation()}>
        <Checkbox
          checked={selected}
          onCheckedChange={() => h.toggleSelect(o.key)}
          data-testid={`oss-select-${o.key}`}
        />
      </td>
      <td className="px-2 py-1">
        <span className="flex items-center gap-1">
          {createElement(typeIcon(o.contentType, o.key), {
            className: `size-3 shrink-0 ${typeIconColor(o.contentType, o.key)}`,
          })}
          <span className="truncate">{prefixLeafName(o.key)}</span>
        </span>
      </td>
      <td className="px-2 py-1 text-muted-foreground">{formatBytes(o.size)}</td>
      <td className="px-2 py-1">
        {o.storageClass ? (
          <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {o.storageClass}
          </span>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="px-2 py-1 text-muted-foreground">
        {o.lastModified ? new Date(o.lastModified * 1000).toLocaleString() : "—"}
      </td>
      <td className="px-2 py-1 text-right">
        {download && (
          <button
            type="button"
            className={downloadButtonClassName}
            onClick={(e) => {
              e.stopPropagation();
              download(o.key);
            }}
            title={h.downloadLabel}
            data-testid={`oss-download-${o.key}`}
          >
            <Download className="size-3" />
          </button>
        )}
      </td>
    </tr>
  );
});
