import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Cylinder, Monitor, Server } from "lucide-react";
import { cn } from "@opskat/ui";
import { useAssetStore } from "@/stores/assetStore";
import { useTabStore, type TransferSource } from "@/stores/tabStore";
import { getTerminalActiveAssetIds, useTerminalStore } from "@/stores/terminalStore";
import { getAssetType } from "@/lib/assetTypes";
import { formatTransferSourceLabel, sameTransferSource } from "@/stores/transferStore";

export interface SourceSwitcherProps {
  currentSource: TransferSource;
  otherSource: TransferSource;
  onSelect: (source: TransferSource) => void;
  onOpenChange?: (open: boolean) => void;
}

function SourceIcon({ kind, className }: { kind: TransferSource["kind"]; className?: string }) {
  if (kind === "local") return <Monitor className={className} />;
  if (kind === "ssh") return <Server className={className} />;
  if (kind === "oss") return <Cylinder className={className} />;
  return <Monitor className={className} />;
}

export function SourceSwitcher({ currentSource, otherSource, onSelect, onOpenChange }: SourceSwitcherProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const assets = useAssetStore((s) => s.assets);
  // 订阅 tabData 与 tabs，以便终端连上/断开时刷新已连接标记
  const terminalTabData = useTerminalStore((s) => s.tabData);
  const tabs = useTabStore((s) => s.tabs);

  const connectedAssetIds = useMemo(() => {
    void terminalTabData;
    void tabs;
    return getTerminalActiveAssetIds();
  }, [terminalTabData, tabs]);

  const { sshSources, ossSources } = useMemo(() => {
    const sshList: Array<{ source: TransferSource; assetId: number; name: string }> = [];
    const ossList: Array<{ source: TransferSource; assetId: number; name: string }> = [];
    for (const asset of assets) {
      const kind = getAssetType(asset.Type)?.transferSourceKind;
      if (kind === "ssh") {
        sshList.push({
          source: { kind: "ssh", assetId: asset.ID, assetName: asset.Name },
          assetId: asset.ID,
          name: asset.Name,
        });
      } else if (kind === "oss") {
        ossList.push({
          source: { kind: "oss", assetId: asset.ID, assetName: asset.Name },
          assetId: asset.ID,
          name: asset.Name,
        });
      }
    }
    return { sshSources: sshList, ossSources: ossList };
  }, [assets]);

  const setOpenState = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        onOpenChange?.(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        onOpenChange?.(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onOpenChange]);

  const handleChoose = (source: TransferSource) => {
    if (sameTransferSource(source, otherSource)) return;
    setOpenState(false);
    if (!sameTransferSource(source, currentSource)) {
      onSelect(source);
    }
  };

  const localSource: TransferSource = { kind: "local" };
  const localDisabled = sameTransferSource(localSource, otherSource);
  const localSelected = sameTransferSource(localSource, currentSource);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="source-switcher-trigger"
        aria-expanded={open}
        onClick={() => setOpenState(!open)}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground",
          "hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          currentSource.kind === "empty" && "text-muted-foreground"
        )}
      >
        <SourceIcon kind={currentSource.kind} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="max-w-[160px] truncate">{formatTransferSourceLabel(currentSource)}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div
          data-testid="source-switcher-menu"
          role="listbox"
          className="absolute left-0 top-full z-40 mt-1 w-64 max-h-80 overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
        >
          {/* 分组 1：本机 */}
          <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
            {t("transfer.source.groupLocal")}
          </div>
          <button
            type="button"
            data-testid="source-option-local"
            disabled={localDisabled}
            aria-disabled={localDisabled}
            onClick={() => handleChoose(localSource)}
            className={cn(
              "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs",
              localDisabled
                ? "cursor-not-allowed text-muted-foreground opacity-50"
                : "hover:bg-accent hover:text-accent-foreground",
              localSelected && "bg-accent/60 font-medium"
            )}
          >
            <Monitor className="h-3.5 w-3.5 shrink-0" />
            <span className="flex-1 truncate">{t("transfer.source.local")}</span>
            {localDisabled && (
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {t("transfer.source.inUseOnOtherSide")}
              </span>
            )}
            {localSelected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
          </button>

          {/* 分组 2：SSH 主机 */}
          <div className="mt-1 border-t border-border/60 pt-1">
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t("transfer.source.groupSSH")}
            </div>
            {sshSources.length === 0 ? (
              <div className="px-2 py-1 text-[11px] text-muted-foreground">{t("transfer.source.noAssets")}</div>
            ) : (
              sshSources.map((item) => {
                const disabled = sameTransferSource(item.source, otherSource);
                const selected = sameTransferSource(item.source, currentSource);
                const isConnected = connectedAssetIds.has(item.assetId);
                return (
                  <button
                    key={`ssh-${item.assetId}`}
                    type="button"
                    data-testid={`source-option-ssh-${item.assetId}`}
                    disabled={disabled}
                    aria-disabled={disabled}
                    onClick={() => handleChoose(item.source)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs",
                      disabled
                        ? "cursor-not-allowed text-muted-foreground opacity-50"
                        : "hover:bg-accent hover:text-accent-foreground",
                      selected && "bg-accent/60 font-medium"
                    )}
                  >
                    <Server className="h-3.5 w-3.5 shrink-0" />
                    <span className="flex-1 truncate">{item.name}</span>
                    {isConnected && (
                      <span
                        data-testid={`source-connected-ssh-${item.assetId}`}
                        title={t("transfer.source.connectedTerminal")}
                        className="h-2 w-2 shrink-0 rounded-full bg-success"
                      />
                    )}
                    {disabled && (
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {t("transfer.source.inUseOnOtherSide")}
                      </span>
                    )}
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                  </button>
                );
              })
            )}
          </div>

          {/* 分组 3：对象存储 */}
          <div className="mt-1 border-t border-border/60 pt-1">
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t("transfer.source.groupOSS")}
            </div>
            {ossSources.length === 0 ? (
              <div className="px-2 py-1 text-[11px] text-muted-foreground">{t("transfer.source.noAssets")}</div>
            ) : (
              ossSources.map((item) => {
                const disabled = sameTransferSource(item.source, otherSource);
                const selected = sameTransferSource(item.source, currentSource);
                return (
                  <button
                    key={`oss-${item.assetId}`}
                    type="button"
                    data-testid={`source-option-oss-${item.assetId}`}
                    disabled={disabled}
                    aria-disabled={disabled}
                    onClick={() => handleChoose(item.source)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs",
                      disabled
                        ? "cursor-not-allowed text-muted-foreground opacity-50"
                        : "hover:bg-accent hover:text-accent-foreground",
                      selected && "bg-accent/60 font-medium"
                    )}
                  >
                    <Cylinder className="h-3.5 w-3.5 shrink-0" />
                    <span className="flex-1 truncate">{item.name}</span>
                    {disabled && (
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {t("transfer.source.inUseOnOtherSide")}
                      </span>
                    )}
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
