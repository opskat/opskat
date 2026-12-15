import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AlertTriangle, ArrowDown, ArrowLeftRight, ArrowUp, ChevronDown, ChevronUp, RotateCw, X } from "lucide-react";
import { Button, cn } from "@opskat/ui";
import { useSFTPStore, type SFTPTransfer } from "@/stores/sftpStore";
import { TRANSFER_STATUS } from "@/components/common/transferStatus";
import { formatBytes, formatSpeed } from "@/lib/formatBytes";
import { pathBaseName } from "@/lib/pathBaseName";
import { errorMessage } from "@/lib/errorMessage";

export interface TransferQueueBarProps {
  tabId: string;
}

function DirectionIcon({ direction }: { direction: SFTPTransfer["direction"] }) {
  if (direction === "upload") return <ArrowUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  if (direction === "download") {
    return <ArrowDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  }
  return <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

function TransferQueueRow({ transfer }: { transfer: SFTPTransfer }) {
  const { t } = useTranslation();
  const cancelTransfer = useSFTPStore((s) => s.cancelTransfer);
  const retryTransfer = useSFTPStore((s) => s.retryTransfer);
  const clearTransfer = useSFTPStore((s) => s.clearTransfer);

  const meta = transfer.xferMeta;
  const active = transfer.status === "active";
  const canRetry =
    (transfer.status === "error" || transfer.status === "cancelled") && Boolean(transfer.xferRetry || transfer.retry);
  const percent =
    transfer.bytesTotal > 0 ? Math.min(100, Math.round((transfer.bytesDone / transfer.bytesTotal) * 100)) : 0;
  const { icon: StatusIcon, iconClass, labelKey } = TRANSFER_STATUS[transfer.status];

  const displayName = meta?.displayName || pathBaseName(transfer.currentFile || "");
  const routeText = meta ? `${meta.srcLabel}:${meta.srcDir || "/"} → ${meta.dstLabel}:${meta.dstDir || "/"}` : "";

  const skippedCount = transfer.skipped?.length ?? 0;
  const skippedPreview = useMemo(() => {
    if (!transfer.skipped || transfer.skipped.length === 0) return "";
    const names = transfer.skipped.slice(0, 3).map((p) => pathBaseName(p) || p);
    return transfer.skipped.length > 3 ? `${names.join(", ")} …` : names.join(", ");
  }, [transfer.skipped]);

  const errorDetails = useMemo(() => {
    if (transfer.status !== "error") return null;
    if (transfer.failed && transfer.failed.length > 0) {
      if (transfer.failed.length === 1) {
        return transfer.failed[0].error || transfer.error || "";
      }
      const detail = transfer.failed.map((f) => `${pathBaseName(f.srcPath)}: ${f.error}`).join("; ");
      return t("transfer.queue.partialFailed", { count: transfer.failed.length, detail });
    }
    return transfer.error || null;
  }, [t, transfer.error, transfer.failed, transfer.status]);

  return (
    <div
      data-testid={`transfer-queue-row-${transfer.transferId}`}
      className="border-b border-border/50 px-2.5 py-1.5 text-xs last:border-b-0"
    >
      <div className="flex items-center gap-2 min-w-0">
        <StatusIcon className={cn("h-3.5 w-3.5 shrink-0", iconClass)} aria-hidden />
        <DirectionIcon direction={transfer.direction} />

        <div className="flex items-center gap-1.5 min-w-0 w-52 shrink-0">
          <span className="truncate font-medium text-foreground" title={displayName}>
            {displayName}
          </span>
          {meta?.isRelay && (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">
              {t("transfer.queue.viaLocal")}
            </span>
          )}
          {meta?.moveSource && (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[11px] text-muted-foreground">
              {t("transfer.queue.moveTag")}
            </span>
          )}
        </div>

        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground font-mono" title={routeText}>
          {routeText}
        </span>

        <div className="flex items-center gap-2 shrink-0 w-48">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "h-full rounded-full transition-all duration-200",
                transfer.status === "error" ? "bg-destructive" : "bg-primary"
              )}
              style={{ width: `${transfer.status === "done" ? 100 : percent}%` }}
            />
          </div>
          <span className="w-16 text-right text-[11px] tabular-nums text-muted-foreground">
            {active ? `${percent}%` : t(labelKey)}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {(active || transfer.bytesTotal > 0) && (
            <span>
              {formatBytes(transfer.bytesDone)}/{formatBytes(transfer.bytesTotal)}
            </span>
          )}
          {active && transfer.speed > 0 && <span>{formatSpeed(transfer.speed)}</span>}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {active && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`transfer-queue-cancel-${transfer.transferId}`}
              className="h-6 px-2 text-[11px]"
              onClick={() => cancelTransfer(transfer.transferId)}
            >
              {t("transfer.queue.cancel")}
            </Button>
          )}
          {canRetry && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`transfer-queue-retry-${transfer.transferId}`}
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => {
                void retryTransfer(transfer.transferId).catch((err) => toast.error(errorMessage(err)));
              }}
            >
              <RotateCw className="h-3 w-3" aria-hidden />
              {t("transfer.queue.retry")}
            </Button>
          )}
          {!active && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              title={t("transfer.queue.remove")}
              aria-label={t("transfer.queue.remove")}
              onClick={() => clearTransfer(transfer.transferId)}
            >
              <X className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>

      {errorDetails && (
        <div className="mt-1 flex items-center gap-1.5 pl-6 text-[11px] text-destructive break-all">
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
          <span>{errorDetails}</span>
        </div>
      )}

      {skippedCount > 0 && (
        <div className="mt-1 pl-6 text-[11px] text-warning break-all">
          {t("transfer.queue.skippedSymlinks", { count: skippedCount, paths: skippedPreview })}
        </div>
      )}
    </div>
  );
}

export function TransferQueueBar({ tabId }: TransferQueueBarProps) {
  const { t } = useTranslation();
  const allTransfers = useSFTPStore((s) => s.transfers);
  const clearCompletedForTab = useSFTPStore((s) => s.clearCompletedForTab);

  const transfers = useMemo(
    () => Object.values(allTransfers).filter((tr) => tr.tabId === tabId),
    [allTransfers, tabId]
  );

  const [open, setOpen] = useState(false);
  const prevCountRef = useRef(transfers.length);

  // 新传输进入队列时自动展开，方便观察进度
  useEffect(() => {
    if (transfers.length > prevCountRef.current) {
      setOpen(true);
    }
    prevCountRef.current = transfers.length;
  }, [transfers.length]);

  const activeCount = transfers.filter((tr) => tr.status === "active").length;
  const doneCount = transfers.filter((tr) => tr.status === "done").length;
  const errorCount = transfers.filter((tr) => tr.status === "error").length;
  const hasFinished = transfers.some((tr) => tr.status !== "active");

  return (
    <div data-testid="transfer-queue-bar" className="shrink-0 border-t border-border bg-background">
      <div data-testid="transfer-queue-header" className="flex h-7 items-center gap-3 bg-muted/20 px-2.5 text-[11px]">
        <button
          type="button"
          data-testid="transfer-queue-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1 font-medium text-foreground hover:text-primary"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          <span>{t("transfer.queue.title")}</span>
        </button>

        <span className="text-muted-foreground">
          {t("transfer.queue.summary", { active: activeCount, done: doneCount })}
          {errorCount > 0 ? ` · ${t("transfer.queue.errorCount", { count: errorCount })}` : ""}
        </span>

        {hasFinished && (
          <button
            type="button"
            data-testid="transfer-queue-clear"
            onClick={() => clearCompletedForTab(tabId)}
            className="ml-auto text-muted-foreground hover:text-foreground"
          >
            {t("transfer.queue.clearCompleted")}
          </button>
        )}
      </div>

      {open && (
        <div className="max-h-40 overflow-y-auto border-t border-border">
          {transfers.length === 0 ? (
            <div className="px-3 py-3 text-xs text-muted-foreground">{t("transfer.queue.empty")}</div>
          ) : (
            transfers.map((tr) => <TransferQueueRow key={tr.transferId} transfer={tr} />)
          )}
        </div>
      )}
    </div>
  );
}
