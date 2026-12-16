import { lazy, Suspense, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import logoLight from "@/assets/images/logo.png";
import logoDark from "@/assets/images/logo-dark.png";
import { useTerminalStore } from "@/stores/terminalStore";
import { useAssetStore } from "@/stores/assetStore";
import {
  openSettingsTab,
  useTabStore,
  type EditorTabMeta,
  type QueryTabMeta,
  type PageTabMeta,
  type InfoTabMeta,
} from "@/stores/tabStore";
import { useSFTPStore } from "@/stores/sftpStore";
import "@/stores/transferStore";
import { useShortcutStore, formatBinding, type ShortcutAction } from "@/stores/shortcutStore";
import { asset_entity } from "../../../wailsjs/go/models";
import { ExtensionPage } from "@/extension";
import { TopTabBar } from "./TopTabBar";
import { useLayoutStore } from "@/stores/layoutStore";

const AssetDetail = lazy(() => import("@/components/asset/AssetDetail").then((m) => ({ default: m.AssetDetail })));
const GroupDetail = lazy(() => import("@/components/asset/GroupDetail").then((m) => ({ default: m.GroupDetail })));
const SplitPane = lazy(() => import("@/components/terminal/SplitPane").then((m) => ({ default: m.SplitPane })));
const TerminalToolbar = lazy(() =>
  import("@/components/terminal/TerminalToolbar").then((m) => ({ default: m.TerminalToolbar }))
);
const FileManagerPanel = lazy(() =>
  import("@/components/terminal/FileManagerPanel").then((m) => ({ default: m.FileManagerPanel }))
);
const SettingsPage = lazy(() =>
  import("@/components/settings/SettingsPage").then((m) => ({ default: m.SettingsPage }))
);
const CredentialManager = lazy(() =>
  import("@/components/settings/CredentialManager").then((m) => ({ default: m.CredentialManager }))
);
const AuditLogPage = lazy(() => import("@/components/audit/AuditLogPage").then((m) => ({ default: m.AuditLogPage })));
const PortForwardPage = lazy(() =>
  import("@/components/forward/PortForwardPage").then((m) => ({ default: m.PortForwardPage }))
);
const SnippetsPage = lazy(() => import("@/components/snippet/SnippetsPage").then((m) => ({ default: m.SnippetsPage })));
const AIChatContent = lazy(() => import("@/components/ai/AIChatContent").then((m) => ({ default: m.AIChatContent })));
const DatabasePanel = lazy(() =>
  import("@/components/query/DatabasePanel").then((m) => ({ default: m.DatabasePanel }))
);
const RedisPanel = lazy(() => import("@/components/query/RedisPanel").then((m) => ({ default: m.RedisPanel })));
const MongoDBPanel = lazy(() => import("@/components/query/MongoDBPanel").then((m) => ({ default: m.MongoDBPanel })));
const KafkaPanel = lazy(() => import("@/components/query/KafkaPanel").then((m) => ({ default: m.KafkaPanel })));
const EtcdPanel = lazy(() => import("@/components/query/EtcdPanel").then((m) => ({ default: m.EtcdPanel })));
const OSSBrowserPanel = lazy(() =>
  import("@/components/query/OSSBrowserPanel").then((m) => ({ default: m.OSSBrowserPanel }))
);
const K8sClusterPage = lazy(() =>
  import("@/components/k8s/K8sClusterPage").then((m) => ({ default: m.K8sClusterPage }))
);
const RemoteFileEditorTab = lazy(() =>
  import("@/components/terminal/editor/RemoteFileEditorTab").then((m) => ({ default: m.RemoteFileEditorTab }))
);
const TransferTabPanel = lazy(() =>
  import("@/components/transfer/TransferTabPanel").then((m) => ({ default: m.TransferTabPanel }))
);
const VNCPanel = lazy(() => import("@/components/vnc/VNCPanel").then((m) => ({ default: m.VNCPanel })));
const RDPPanel = lazy(() => import("@/components/rdp/RDPPanel").then((m) => ({ default: m.RDPPanel })));

// Remote-desktop panes own a live backend session that their unmount cleanup closes,
// so they stay mounted for every open tab. Inactive panes use display:none because
// canvas/WebView compositing can leak pixels through an ancestor's visibility:hidden.
const REMOTE_PANE_PAGE_IDS = new Set(["vnc", "rdp"]);

interface MainPanelProps {
  onEditAsset: (asset: asset_entity.Asset) => void;
  onDeleteAsset: (id: number) => void;
  onConnectAsset: (asset: asset_entity.Asset) => void;
  topBarHidden?: boolean;
}

function PanelFallback() {
  return (
    <div className="flex h-full items-center justify-center bg-background">
      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
    </div>
  );
}

function LazySurface({ children }: { children: ReactNode }) {
  return <Suspense fallback={<PanelFallback />}>{children}</Suspense>;
}

export function MainPanel({ onEditAsset, onDeleteAsset, onConnectAsset, topBarHidden = false }: MainPanelProps) {
  const { t } = useTranslation();

  const tabs = useTabStore((s) => s.tabs);
  const activeTabId = useTabStore((s) => s.activeTabId);

  const tabData = useTerminalStore((s) => s.tabData);
  const connectingAssetIds = useTerminalStore((s) => s.connectingAssetIds);

  const assets = useAssetStore((s) => s.assets);
  const groups = useAssetStore((s) => s.groups);
  const initialized = useAssetStore((s) => s.initialized);
  const fileManagerOpenTabs = useSFTPStore((s) => s.fileManagerOpenTabs);
  const fileManagerWidth = useSFTPStore((s) => s.fileManagerWidth);
  const setFileManagerWidth = useSFTPStore((s) => s.setFileManagerWidth);

  const tabBarLayout = useLayoutStore((s) => s.tabBarLayout);
  const shortcuts = useShortcutStore((s) => s.shortcuts);

  const SHORTCUT_HINTS: ReadonlyArray<readonly [ShortcutAction, string]> = [
    ["panel.ai", "panelAi"],
    ["panel.filter", "panelFilter"],
    ["panel.sidebar", "panelSidebar"],
    ["page.settings", "pageSettings"],
  ] as const;

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const hasTabs = tabs.length > 0;

  const terminalTabs = tabs.filter((tab) => tab.type === "terminal");
  const aiTabs = tabs.filter((tab) => tab.type === "ai");
  const queryTabs = tabs.filter((tab) => tab.type === "query");
  const editorTabs = tabs.filter((tab) => tab.type === "editor");
  const transferTabs = tabs.filter((tab) => tab.type === "transfer");
  const remotePaneTabs = tabs.filter(
    (tab) => tab.type === "page" && REMOTE_PANE_PAGE_IDS.has((tab.meta as PageTabMeta).pageId)
  );
  const extensionPageTabs = tabs.filter((tab) => tab.type === "page" && !!(tab.meta as PageTabMeta).extensionName);

  function renderActiveContent() {
    if (!activeTab) return null;

    switch (activeTab.type) {
      case "page": {
        const meta = activeTab.meta as PageTabMeta;
        switch (meta.pageId) {
          case "settings":
            return (
              <div className="absolute inset-0 bg-background">
                <SettingsPage />
              </div>
            );
          case "sshkeys":
            return (
              <div className="absolute inset-0 bg-background flex flex-col">
                <div className="px-4 py-3 border-b">
                  <h2 className="font-semibold">{t("nav.sshKeys")}</h2>
                </div>
                <div className="flex-1 overflow-y-auto p-4">
                  <div className="max-w-4xl mx-auto">
                    <CredentialManager />
                  </div>
                </div>
              </div>
            );
          case "audit":
            return (
              <div className="absolute inset-0 bg-background">
                <AuditLogPage />
              </div>
            );
          case "forward":
            return (
              <div className="absolute inset-0 bg-background">
                <PortForwardPage />
              </div>
            );
          case "snippets":
            return (
              <div className="absolute inset-0 bg-background">
                <SnippetsPage />
              </div>
            );
          case "k8s-cluster": {
            const k8sAsset = meta.assetId ? assets.find((a) => a.ID === meta.assetId) : null;
            if (!k8sAsset) return null;
            return <K8sClusterPage asset={k8sAsset} />;
          }
          default:
            return null;
        }
      }

      case "info": {
        const meta = activeTab.meta as InfoTabMeta;
        if (meta.targetType === "asset") {
          const asset = assets.find((a) => a.ID === meta.targetId);
          if (!asset) {
            if (!initialized) {
              return (
                <div className="flex items-center justify-center h-full">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              );
            }
            return null;
          }
          return (
            <AssetDetail
              asset={asset}
              isConnecting={connectingAssetIds.has(asset.ID)}
              onEdit={() => onEditAsset(asset)}
              onDelete={() => onDeleteAsset(asset.ID)}
              onConnect={() => onConnectAsset(asset)}
            />
          );
        } else {
          const group = groups.find((g) => g.ID === meta.targetId);
          if (!group) {
            if (!initialized) {
              return (
                <div className="flex items-center justify-center h-full">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              );
            }
            return null;
          }
          return <GroupDetail group={group} />;
        }
      }

      default:
        // terminal, ai, query are rendered via visibility pattern below
        return null;
    }
  }

  return (
    <div className="flex flex-1 flex-col min-w-0">
      {/* Tab bar with integrated drag region (top layout only) */}
      {hasTabs && tabBarLayout === "top" && <TopTabBar topmost={topBarHidden} />}

      {/* Content area */}
      <div className="flex-1 relative min-h-0 overflow-hidden">
        {/* Terminal tabs: visibility-based to preserve xterm state */}
        {terminalTabs.map((tab) => {
          const data = tabData[tab.id];
          const isActive = activeTabId === tab.id;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 flex flex-col"
              style={{
                visibility: isActive ? "visible" : "hidden",
                pointerEvents: isActive ? "auto" : "none",
              }}
            >
              <LazySurface>
                <div className="flex-1 min-h-0 overflow-hidden flex">
                  <div className="flex-1 min-w-0 overflow-hidden">
                    {data && (
                      <SplitPane
                        node={data.splitTree}
                        tabId={tab.id}
                        isTabActive={isActive}
                        activePaneId={data.activePaneId}
                        showFocusRing={data.splitTree.type === "split"}
                        path={[]}
                      />
                    )}
                  </div>
                  {data?.activePaneId && (
                    <FileManagerPanel
                      assetId={tab.meta.type === "terminal" ? tab.meta.assetId : 0}
                      tabId={tab.id}
                      sessionId={data.activePaneId}
                      isActive={isActive}
                      isOpen={!!fileManagerOpenTabs[tab.id]}
                      width={fileManagerWidth}
                      onWidthChange={setFileManagerWidth}
                    />
                  )}
                </div>
                <TerminalToolbar tabId={tab.id} />
              </LazySurface>
            </div>
          );
        })}

        {/* AI tabs: visibility-based */}
        {aiTabs.map((tab) => {
          const isActive = activeTabId === tab.id;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 bg-background"
              style={{
                visibility: isActive ? "visible" : "hidden",
                pointerEvents: isActive ? "auto" : "none",
              }}
            >
              <LazySurface>
                <AIChatContent tabId={tab.id} />
              </LazySurface>
            </div>
          );
        })}

        {remotePaneTabs.map((tab) => {
          const meta = tab.meta as PageTabMeta;
          const asset = meta.assetId ? assets.find((item) => item.ID === meta.assetId) : null;
          if (!asset) return null;
          const isActive = activeTabId === tab.id;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 bg-background"
              style={{ display: isActive ? "block" : "none" }}
            >
              <LazySurface>
                {meta.pageId === "vnc" ? (
                  <VNCPanel tabId={tab.id} asset={asset} onEdit={() => onEditAsset(asset)} />
                ) : (
                  <RDPPanel tabId={tab.id} asset={asset} onEdit={() => onEditAsset(asset)} />
                )}
              </LazySurface>
            </div>
          );
        })}

        {/* Extension page tabs: display-based, like query tabs. A page keeps what the user
            did in it (opened tabs, a query and its results) in its own component state, so
            unmounting it on a tab switch would drop that and load the asset's data again. */}
        {extensionPageTabs.map((tab) => {
          const isActive = activeTabId === tab.id;
          const meta = tab.meta as PageTabMeta;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 bg-background"
              style={{ display: isActive ? "block" : "none" }}
            >
              <LazySurface>
                <ExtensionPage extensionName={meta.extensionName!} pageId={meta.pageId} assetId={meta.assetId} />
              </LazySurface>
            </div>
          );
        })}

        {activeTab &&
          activeTab.type === "page" &&
          !(activeTab.meta as PageTabMeta).extensionName &&
          !REMOTE_PANE_PAGE_IDS.has((activeTab.meta as PageTabMeta).pageId) && (
            // key: every page tab renders at this one spot, so without it switching between two
            // tabs of the same page (two assets' cluster pages) would hand the second tab the
            // first one's component instance and state.
            <div key={activeTab.id} className="absolute inset-0 bg-background">
              <LazySurface>{renderActiveContent()}</LazySurface>
            </div>
          )}
        {/* Query tabs: display-based — sticky thead would leak as a composited
            layer if the parent only toggled visibility. State is in zustand,
            so display:none is safe here. */}
        {queryTabs.map((tab) => {
          const isActive = activeTabId === tab.id;
          const meta = tab.meta as QueryTabMeta;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 bg-background"
              style={{ display: isActive ? "block" : "none" }}
            >
              <LazySurface>
                {meta.assetType === "database" ? (
                  <DatabasePanel tabId={tab.id} />
                ) : meta.assetType === "redis" ? (
                  <RedisPanel tabId={tab.id} />
                ) : meta.assetType === "kafka" ? (
                  <KafkaPanel tabId={tab.id} />
                ) : meta.assetType === "etcd" ? (
                  <EtcdPanel tabId={tab.id} />
                ) : meta.assetType === "oss" ? (
                  <OSSBrowserPanel tabId={tab.id} />
                ) : (
                  <MongoDBPanel tabId={tab.id} />
                )}
              </LazySurface>
            </div>
          );
        })}

        {/* Editor tabs: display-based so Monaco keeps its model, scroll and undo stack
            while the user switches to another tab. 内置编辑器 tab 占满主区，不挂文件面板。 */}
        {editorTabs.map((tab) => {
          const isActive = activeTabId === tab.id;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 bg-background"
              style={{ display: isActive ? "block" : "none" }}
            >
              <LazySurface>
                <RemoteFileEditorTab meta={tab.meta as EditorTabMeta} />
              </LazySurface>
            </div>
          );
        })}

        {/* Transfer tabs: display-based so both sides keep their SSH sessions, directory state and selection. */}
        {transferTabs.map((tab) => {
          const isActive = activeTabId === tab.id;
          return (
            <div
              key={tab.id}
              className="absolute inset-0 bg-background"
              style={{ display: isActive ? "flex" : "none" }}
            >
              <LazySurface>
                <TransferTabPanel tabId={tab.id} isActive={isActive} />
              </LazySurface>
            </div>
          );
        })}

        {/* Page and info tabs: rendered only when active */}
        {activeTab && activeTab.type === "info" && (
          <div className="absolute inset-0 bg-background">
            <LazySurface>{renderActiveContent()}</LazySurface>
          </div>
        )}

        {/* Welcome screen when no active tab */}
        {!activeTab && (
          <div className="absolute inset-0 flex items-center justify-center overflow-y-auto bg-gradient-to-br from-background via-background to-primary/5 p-6">
            <div className="text-center space-y-5">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10">
                <img src={logoLight} alt="opskat" className="h-10 w-10 rounded-lg dark:hidden" />
                <img src={logoDark} alt="opskat" className="h-10 w-10 rounded-lg hidden dark:block" />
              </div>
              <div className="space-y-1">
                <h2 className="text-2xl font-semibold tracking-tight">{t("app.title")}</h2>
                <p className="text-sm text-muted-foreground">{t("app.subtitle")}</p>
              </div>
              <p className="text-xs text-muted-foreground">{t("app.hint")}</p>

              <div className="mx-auto w-fit rounded-lg border border-border/60 bg-muted/30 px-5 py-4 text-left text-xs text-muted-foreground/80">
                <ul className="flex flex-col gap-2">
                  {(["doubleClick", "click", "rightClick"] as const).map((k) => (
                    <li key={k} className="flex items-center gap-2">
                      <kbd className="inline-flex min-w-[52px] items-center justify-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground/70">
                        {t(`app.hints.${k}Key`)}
                      </kbd>
                      <span>{t(`app.hints.${k}`)}</span>
                    </li>
                  ))}
                </ul>
                <div className="my-3 h-px w-full bg-border/70" />
                <div className="mb-2 text-[11px] uppercase tracking-wider text-muted-foreground/60">
                  {t("app.shortcuts.title")}
                </div>
                <ul className="flex flex-col gap-2">
                  {SHORTCUT_HINTS.map(([action, key]) => (
                    <li key={action} className="flex items-center gap-2">
                      <kbd className="inline-flex min-w-[52px] items-center justify-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground/70">
                        {formatBinding(shortcuts[action])}
                      </kbd>
                      <span>{t(`app.shortcuts.${key}`)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <button
                type="button"
                onClick={() => openSettingsTab(t("nav.settings"), "shortcuts")}
                className="text-xs text-muted-foreground/70 transition-colors hover:text-foreground"
              >
                {t("app.shortcuts.all")} →
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
