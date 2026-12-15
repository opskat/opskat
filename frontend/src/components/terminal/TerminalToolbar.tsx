import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Activity, ArrowLeftRight, FolderOpen, Folder, FileCode } from "lucide-react";
import { Button } from "@opskat/ui";
import { useAssetStore } from "@/stores/assetStore";
import { useSFTPStore } from "@/stores/sftpStore";
import { useTabStore } from "@/stores/tabStore";
import { useTerminalStore, TRANSPORTS } from "@/stores/terminalStore";
import { openTransferTab } from "@/stores/transferStore";
import { getAssetType } from "@/lib/assetTypes";
import { SnippetPopover } from "@/components/snippet/SnippetPopover";
import { TerminalServerStatusDialog } from "@/components/terminal/TerminalServerStatusDialog";
import { bytesToBase64 } from "@/lib/terminalEncode";

interface TerminalToolbarProps {
  tabId: string;
}

export function TerminalToolbar({ tabId }: TerminalToolbarProps) {
  const { t } = useTranslation();
  const [statusOpen, setStatusOpen] = useState(false);
  const tabData = useTerminalStore((s) => s.tabData[tabId]);
  const toggleFileManager = useSFTPStore((s) => s.toggleFileManager);
  const isOpen = useSFTPStore((s) => s.fileManagerOpenTabs[tabId]);
  const tabMeta = useTabStore((s) => s.tabs.find((tab) => tab.id === tabId)?.meta);
  const assetId = tabMeta?.type === "terminal" ? tabMeta.assetId : undefined;
  const transferAsset = useAssetStore((s) => (assetId ? s.assets.find((a) => a.ID === assetId) : undefined));
  const sessionSync = useTerminalStore((s) => s.sessionSync);

  const activePaneId = tabData?.activePaneId;
  const activePane = activePaneId ? tabData?.panes[activePaneId] : undefined;
  const activePaneConnected = activePane?.connected ?? false;
  const activeTransport = activePane?.transport ?? "ssh";
  const activeSpec = TRANSPORTS[activeTransport];

  const handleSnippetInsert = useCallback(
    (content: string, { withEnter }: { withEnter: boolean }) => {
      if (!activePaneId) return;
      const payload = withEnter ? content + "\r" : content;
      activeSpec.write(activePaneId, bytesToBase64(new TextEncoder().encode(payload))).catch(console.error);
    },
    [activePaneId, activeSpec]
  );

  if (!tabData) return null;
  if (Object.keys(tabData.panes).length === 0) return null;

  const Icon = isOpen ? FolderOpen : Folder;
  const canOpenTransfer = !!transferAsset && !!getAssetType(transferAsset.Type)?.transferSourceKind;
  const paneSync = activePaneId ? sessionSync[activePaneId] : undefined;
  const handleOpenTransfer = () => {
    if (!transferAsset) return;
    const dir = paneSync?.cwdKnown && paneSync.cwd ? paneSync.cwd : undefined;
    openTransferTab({
      assetId: transferAsset.ID,
      assetName: transferAsset.Name,
      assetType: transferAsset.Type,
      ...(dir ? { dir } : {}),
    });
  };

  return (
    <div className="flex items-center gap-1 px-2 py-1 border-t bg-background shrink-0">
      <div className="flex-1" />
      <SnippetPopover
        category="shell"
        showSendWithEnter
        onInsert={handleSnippetInsert}
        trigger={
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("snippet.popover.triggerButton")}
            aria-label={t("snippet.popover.triggerButton")}
            disabled={!activePaneConnected}
          >
            <FileCode className="h-3.5 w-3.5" />
          </Button>
        }
      />
      {activeTransport === "ssh" && activePaneConnected && activePaneId && (
        <>
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("terminal.serverStatus.trigger")}
            aria-label={t("terminal.serverStatus.trigger")}
            onClick={() => setStatusOpen(true)}
          >
            <Activity className="h-3.5 w-3.5" />
          </Button>
          <TerminalServerStatusDialog open={statusOpen} onOpenChange={setStatusOpen} sessionId={activePaneId} />
        </>
      )}
      {activeSpec.hasDirectorySync && (
        <Button
          variant={isOpen ? "secondary" : "ghost"}
          size="icon-xs"
          title={t("sftp.fileManager")}
          onClick={() => toggleFileManager(tabId)}
        >
          <Icon className="h-3.5 w-3.5" />
        </Button>
      )}
      {canOpenTransfer && (
        <Button
          variant="ghost"
          size="icon-xs"
          title={t("transfer.entry.open")}
          aria-label={t("transfer.entry.open")}
          onClick={handleOpenTransfer}
        >
          <ArrowLeftRight className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
