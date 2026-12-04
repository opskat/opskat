import { lazy, Suspense, useRef, useState, useEffect } from "react";
import { cn, useResizeHandle } from "@opskat/ui";
import { useShallow } from "zustand/shallow";
import type { ChatAttachment } from "@/lib/aiAttachments";
import { useAIStore } from "@/stores/aiStore";
import { useFullscreen } from "@/hooks/useFullscreen";
import { useTrailingSpace } from "@/hooks/useTrailingSpace";
import { SideAssistantHeader } from "./SideAssistantHeader";
import { SideAssistantContextBar } from "./SideAssistantContextBar";
import { SideAssistantHistoryDropdown } from "./SideAssistantHistoryDropdown";
import { SideAssistantTabBar } from "./SideAssistantTabBar";
import { Trans } from "react-i18next";
import { History, Loader2 } from "lucide-react";

const AIChatContent = lazy(() => import("./AIChatContent").then((m) => ({ default: m.AIChatContent })));

const MIN_WIDTH = 280;
const MAIN_AREA_RESERVE = 360;

interface SideAssistantPanelProps {
  collapsed: boolean;
  onToggle: () => void;
  topBarHidden?: boolean;
}

export function SideAssistantPanel({ collapsed, onToggle, topBarHidden = false }: SideAssistantPanelProps) {
  const isFullscreen = useFullscreen();
  const {
    sidebarTabs,
    activeSidebarTabId,
    configured,
    fetchConversations,
    openNewSidebarTab,
    bindSidebarTabToConversation,
    openSidebarConversationInSidebar,
    activateSidebarTab,
    closeSidebarTab,
    promoteSidebarToTab,
    sendFromSidebarTab,
    stopSidebarTab,
  } = useAIStore(
    useShallow((s) => ({
      sidebarTabs: s.sidebarTabs,
      activeSidebarTabId: s.activeSidebarTabId,
      configured: s.configured,
      fetchConversations: s.fetchConversations,
      openNewSidebarTab: s.openNewSidebarTab,
      bindSidebarTabToConversation: s.bindSidebarTabToConversation,
      openSidebarConversationInSidebar: s.openSidebarConversationInSidebar,
      activateSidebarTab: s.activateSidebarTab,
      closeSidebarTab: s.closeSidebarTab,
      promoteSidebarToTab: s.promoteSidebarToTab,
      sendFromSidebarTab: s.sendFromSidebarTab,
      stopSidebarTab: s.stopSidebarTab,
    }))
  );
  // 只订阅侧栏标签各自的状态值：其它会话（含非侧栏会话）的流式刷新不会改变它们，面板就不重渲染。
  const sidebarTabStatuses = useAIStore(useShallow((s) => s.sidebarTabs.map((tab) => s.getSidebarTabStatus(tab.id))));
  const getSidebarTabStatus = (tabId: string) => {
    const index = sidebarTabs.findIndex((tab) => tab.id === tabId);
    return index >= 0 ? (sidebarTabStatuses[index] ?? null) : null;
  };
  const activeSidebarTab = sidebarTabs.find((tab) => tab.id === activeSidebarTabId) ?? null;
  const activeConversationId = activeSidebarTab?.conversationId ?? null;

  const [historyOpen, setHistoryOpen] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  // 宽度上限只来自窗口：侧栏只占用它与主区域（布局里紧挨在它前面）共用的那段宽度，并给主区域留出
  // MAIN_AREA_RESERVE——左侧栏再宽也不会把侧栏挤出窗口，拖拽手柄始终能抓到、能拖回来。
  const sharedWidth = useTrailingSpace(panelRef);
  const {
    size: width,
    isResizing: resizing,
    handleMouseDown: handleResizeStart,
  } = useResizeHandle({
    defaultSize: 360,
    minSize: MIN_WIDTH,
    maxSize: Math.max(MIN_WIDTH, sharedWidth - MAIN_AREA_RESERVE),
    reverse: true,
    storageKey: "ai_sidebar_width",
    targetRef: panelRef,
  });
  const railRef = useRef<HTMLDivElement>(null);

  // rail 折叠状态独立持久化（与面板宽解耦）
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    // 默认窄态：仅当显式存了 "false" 才展开；null/损坏值都按 collapsed=true 处理
    return localStorage.getItem("ai_sidebar_rail_collapsed") !== "false";
  });
  const toggleRailCollapsed = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem("ai_sidebar_rail_collapsed", String(next));
      return next;
    });
  };

  // 宽态 rail 自身的宽度（仅 !railCollapsed 时启用拖拽）
  const {
    size: railExpandedWidth,
    isResizing: railResizing,
    handleMouseDown: handleRailResizeStart,
  } = useResizeHandle({
    defaultSize: 150,
    minSize: 120,
    maxSize: 220,
    reverse: true,
    storageKey: "ai_sidebar_rail_width",
    targetRef: railRef,
  });

  const railRenderWidth = railCollapsed ? 36 : railExpandedWidth;

  useEffect(() => {
    if (configured) fetchConversations();
  }, [configured, fetchConversations]);

  // 侧栏由折叠态展开且尚无会话标签时，自动创建一个空白会话（并按当前左侧激活资产标签页尝试默认关联），
  // 让用户展开即可直接提问，而不影响初始空态展示与既有渲染隔离。
  const prevCollapsedRef = useRef(collapsed);
  useEffect(() => {
    const wasCollapsed = prevCollapsedRef.current;
    prevCollapsedRef.current = collapsed;
    if (wasCollapsed && !collapsed && configured && useAIStore.getState().sidebarTabs.length === 0) {
      openNewSidebarTab();
    }
  }, [collapsed, configured, openNewSidebarTab]);

  // 点击历史下拉外部时关闭弹层，但触发按钮本身仍由自己的 toggle 控制。
  useEffect(() => {
    if (!historyOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest("[data-history-dropdown]")) return;
      if (target.closest("[data-history-trigger]")) return;
      // 忽略从下拉中弹出的 Popover / Dialog —— 它们通过 portal 渲染到 body，
      // 否则会被判为"外部点击"：mousedown 关闭下拉 → 确认按钮随下拉卸载 →
      // click 事件不派发，删除永远触发不了。
      if (target.closest('[data-slot^="popover"]')) return;
      if (target.closest('[data-slot^="alert-dialog"]')) return;
      setHistoryOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [historyOpen]);

  const handleNewChat = () => {
    openNewSidebarTab();
  };

  const handlePromote = async () => {
    if (activeSidebarTabId) {
      await promoteSidebarToTab(activeSidebarTabId);
    }
  };

  const handleHistorySelect = (convId: number) => {
    if (activeSidebarTabId) {
      bindSidebarTabToConversation(activeSidebarTabId, convId);
    } else {
      openSidebarConversationInSidebar(convId);
    }
    setHistoryOpen(false);
  };

  const handleHistoryOpenInTab = (convId: number) => {
    // 已经在侧边打开同会话时直接跳转，避免重复创建宿主。
    openSidebarConversationInSidebar(convId);
    setHistoryOpen(false);
  };

  const handleSendOverride = async (content: string, attachments?: ChatAttachment[]) => {
    if (!activeSidebarTabId) {
      return;
    }
    await sendFromSidebarTab(activeSidebarTabId, content, attachments);
  };

  const handleStopOverride = async () => {
    if (activeSidebarTabId) {
      await stopSidebarTab(activeSidebarTabId);
    }
  };

  return (
    <div
      ref={panelRef}
      className={cn("relative overflow-hidden shrink-0", !resizing && "transition-[width] duration-200")}
      style={{ width: collapsed ? 0 : width }}
    >
      <div
        className="relative flex h-full w-full shrink-0 flex-col border-l border-panel-divider bg-sidebar"
        style={collapsed ? { width } : undefined}
      >
        {!collapsed && (
          <div
            className="absolute left-0 top-0 bottom-0 w-1 cursor-col-resize z-10 hover:bg-primary/20 active:bg-primary/30 transition-colors"
            onMouseDown={handleResizeStart}
          />
        )}
        {resizing && <div className="fixed inset-0 z-50 cursor-col-resize" />}

        {topBarHidden && !isFullscreen && (
          <div className="h-8 w-full shrink-0" style={{ "--wails-draggable": "drag" } as React.CSSProperties} />
        )}

        <div className="relative">
          <SideAssistantHeader
            onToggleCollapse={onToggle}
            onOpenHistory={() => setHistoryOpen((x) => !x)}
            onNewChat={handleNewChat}
            onPromoteToTab={handlePromote}
            canPromote={activeConversationId != null}
            showCollapse={topBarHidden}
          />
          {historyOpen && (
            <SideAssistantHistoryDropdown
              activeConversationId={activeConversationId}
              onSelect={handleHistorySelect}
              onOpenInTab={handleHistoryOpenInTab}
              onClose={() => setHistoryOpen(false)}
            />
          )}
        </div>

        <div className="flex min-h-0 flex-1" data-ai-session-layout="rail-right">
          <div className="flex min-w-0 flex-1 flex-col">
            <SideAssistantContextBar
              key={activeSidebarTab?.id ?? activeConversationId ?? "empty"}
              conversationId={activeConversationId}
              sidebarTabId={activeSidebarTab?.id ?? null}
            />

            {!activeSidebarTab ? (
              <div className="flex-1 flex items-center justify-center p-4 text-center text-sm text-muted-foreground">
                {/* Trans 展开成「文本 + 图标 + 文本」三个并列节点。直接放进 flex 容器时，
                    每段连续文本会各自成为一个匿名 flex item，三者被当作同一行里的三个
                    兄弟盒子排布——长文本折行后，图标与其后的文字会被甩到右侧、与文字
                    错开。这个 span 把它们收进同一个 flex item，恢复正常的行内文本流。 */}
                <span>
                  <Trans
                    i18nKey="ai.sidebar.emptyGuide"
                    components={{
                      history: <History className="inline-block h-3.5 w-3.5 mx-0.5 align-text-bottom" />,
                    }}
                  />
                </span>
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col">
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center">
                      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                    </div>
                  }
                >
                  <AIChatContent
                    sideTabId={activeSidebarTab.id}
                    conversationId={activeConversationId}
                    compact
                    onSendOverride={handleSendOverride}
                    onStopOverride={handleStopOverride}
                  />
                </Suspense>
              </div>
            )}
          </div>

          {sidebarTabs.length > 0 && (
            <aside
              ref={railRef}
              className="relative min-h-0 shrink-0 border-l border-panel-divider/70 bg-sidebar/65"
              style={{ width: railRenderWidth }}
              data-ai-session-rail="right"
            >
              {!railCollapsed && (
                <div
                  className="absolute left-0 top-0 bottom-0 w-1 cursor-col-resize z-10 hover:bg-primary/20 active:bg-primary/30 transition-colors"
                  onMouseDown={handleRailResizeStart}
                />
              )}
              {railResizing && <div className="fixed inset-0 z-50 cursor-col-resize" />}
              <SideAssistantTabBar
                tabs={sidebarTabs}
                activeTabId={activeSidebarTabId}
                getStatus={getSidebarTabStatus}
                collapsed={railCollapsed}
                onActivate={activateSidebarTab}
                onClose={closeSidebarTab}
                onNewChat={handleNewChat}
                onToggleCollapsed={toggleRailCollapsed}
              />
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
