/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { AIChatContent } from "@/components/ai/AIChatContent";
import { SideAssistantContextBar } from "@/components/ai/SideAssistantContextBar";
import { SideAssistantPanel } from "@/components/ai/SideAssistantPanel";
import { getAIAutoLinkActiveTab, setAIAutoLinkActiveTab, useAIStore } from "@/stores/aiStore";
import { useAssetStore } from "@/stores/assetStore";
import { useTabStore } from "@/stores/tabStore";
import { ListConversations, LoadConversationMessages } from "../../../../wailsjs/go/ai/AI";
import { ai } from "../../../../wailsjs/go/models";

vi.mock("@/components/ai/AIChatInput", () => ({
  AIChatInput: function MockAIChatInput({ placeholder }: { placeholder?: string }) {
    return <textarea data-testid="ai-chat-input" placeholder={placeholder} readOnly value="" />;
  },
}));

function makeProvider() {
  return ai.AIProviderInfo.createFrom({
    id: 1,
    name: "OpenAI Official",
    type: "openai_responses",
    model: "gpt-5",
    models: [ai.ProviderModelInput.createFrom({ id: "gpt-5", maxOutputTokens: 0, contextWindow: 0 })],
    isActive: true,
  });
}

describe("3-tier Composer layout & sidebar auto-link", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAssetStore.setState({
      assets: [
        { ID: 10, Name: "prod-web-01", Type: "ssh", GroupID: 0 } as any,
        { ID: 20, Name: "staging-db-01", Type: "database", GroupID: 0 } as any,
      ],
      groups: [],
    });
    useAIStore.setState({
      configured: true,
      providers: [makeProvider()],
      activeProviderId: 1,
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      sidebarTabs: [],
      activeSidebarTabId: null,
      tabStates: {},
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      pendingPermissionModeByTab: {},
    });
    vi.mocked(ListConversations).mockResolvedValue([] as any);
    vi.mocked(LoadConversationMessages).mockResolvedValue([] as any);
  });

  describe("3-tier Composer layout", () => {
    it("places Send/Stop inside input row and isolates model/reasoning/permission pickers in the bottom toolbar", () => {
      render(<AIChatContent sideTabId="sidebar-1" conversationId={null} compact />);

      const inputRow = screen.getByTestId("ai-composer-input-row");
      const toolbar = screen.getByTestId("ai-composer-toolbar");

      expect(within(inputRow).getByTestId("ai-chat-input")).toBeInTheDocument();
      expect(within(inputRow).getByTestId("ai-send-button")).toBeInTheDocument();
      expect(within(toolbar).queryByTestId("ai-send-button")).toBeNull();

      expect(within(toolbar).getByTestId("ai-model-switcher")).toBeInTheDocument();
      expect(within(toolbar).getByTestId("ai-reasoning-effort-picker")).toBeInTheDocument();
      expect(within(toolbar).getByTestId("ai-permission-mode-picker")).toBeInTheDocument();
      expect(within(toolbar).queryByText(/ai\.sendShortcutHint/)).toBeNull();
    });

    it("renders Stop button in input row while generating and shows shortcut hint in non-compact toolbar", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "ai-tab-1",
            type: "ai",
            label: "AI",
            meta: { type: "ai", conversationId: 5, title: "AI" },
          },
        ],
        activeTabId: "ai-tab-1",
      });
      useAIStore.setState({
        conversationMessages: { 5: [] },
        conversationStreaming: { 5: { sending: true, pendingQueue: [] } },
      });

      render(<AIChatContent tabId="ai-tab-1" />);

      const inputRow = screen.getByTestId("ai-composer-input-row");
      const toolbar = screen.getByTestId("ai-composer-toolbar");
      expect(within(inputRow).getByTestId("ai-stop-button")).toBeInTheDocument();
      expect(within(toolbar).getByText(/ai\.sendShortcutHint/)).toBeInTheDocument();
    });
  });

  describe("Auto-link active workspace tab", () => {
    beforeEach(() => setAIAutoLinkActiveTab(true));

    it("openNewSidebarTab auto-links the active left asset workspace tab", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "ssh-tab-10",
            type: "terminal",
            label: "prod-web-01",
            meta: {
              type: "terminal",
              assetId: 10,
              assetName: "prod-web-01",
              assetIcon: "server",
              host: "192.0.2.10",
              port: 22,
              username: "root",
            },
          },
        ],
        activeTabId: "ssh-tab-10",
      });

      const tabId = useAIStore.getState().openNewSidebarTab();
      const created = useAIStore.getState().sidebarTabs.find((t) => t.id === tabId);

      expect(created?.linkedTabId).toBe("ssh-tab-10");
      expect(created?.linkedAssetId).toBe(10);
      expect(created?.linkedAssetName).toBe("prod-web-01");
      expect(created?.linkedAssetType).toBe("ssh");
    });

    it("does not link when the active left workspace tab is not an asset tab", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "settings",
            type: "page",
            label: "Settings",
            meta: { type: "page", pageId: "settings" },
          },
        ],
        activeTabId: "settings",
      });

      const tabId = useAIStore.getState().openNewSidebarTab();
      const created = useAIStore.getState().sidebarTabs.find((t) => t.id === tabId);

      expect(created?.linkedTabId).toBeUndefined();
      expect(created?.linkedAssetId).toBeUndefined();
    });

    it("never hijacks linkedTabId already owned by another sidebar session", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "ssh-tab-10",
            type: "terminal",
            label: "prod-web-01",
            meta: {
              type: "terminal",
              assetId: 10,
              assetName: "prod-web-01",
              assetIcon: "server",
              host: "192.0.2.10",
              port: 22,
              username: "root",
            },
          },
        ],
        activeTabId: "ssh-tab-10",
      });
      useAIStore.setState({
        sidebarTabs: [
          {
            id: "sidebar-existing",
            conversationId: 99,
            title: "Existing",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
            linkedTabId: "ssh-tab-10",
            linkedAssetId: 10,
            linkedAssetName: "prod-web-01",
            linkedAssetType: "ssh",
            syncTab: true,
          },
        ],
        activeSidebarTabId: "sidebar-existing",
      });

      const newTabId = useAIStore.getState().openNewSidebarTab();
      const existing = useAIStore.getState().sidebarTabs.find((t) => t.id === "sidebar-existing");
      const created = useAIStore.getState().sidebarTabs.find((t) => t.id === newTabId);

      expect(existing?.linkedTabId).toBe("ssh-tab-10");
      expect(existing?.syncTab).toBe(true);
      expect(created?.linkedTabId).toBeUndefined();
      expect(created?.linkedAssetId).toBeUndefined();
    });

    it("renders linked asset preview on a blank sidebar tab and allows canceling before sending", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "ssh-tab-10",
            type: "terminal",
            label: "prod-web-01",
            meta: {
              type: "terminal",
              assetId: 10,
              assetName: "prod-web-01",
              assetIcon: "server",
              host: "192.0.2.10",
              port: 22,
              username: "root",
            },
          },
        ],
        activeTabId: "ssh-tab-10",
      });

      const tabId = useAIStore.getState().openNewSidebarTab();
      render(<SideAssistantContextBar conversationId={null} sidebarTabId={tabId} />);

      const bar = screen.getByTestId("linked-asset-chip");
      expect(within(bar).getByTestId("linked-asset-menu-trigger")).toHaveTextContent("prod-web-01");

      fireEvent.pointerDown(within(bar).getByTestId("linked-asset-menu-trigger"), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByTestId("menu-clear"));

      const updated = useAIStore.getState().sidebarTabs.find((t) => t.id === tabId);
      expect(updated?.linkedTabId).toBeNull();
      expect(updated?.linkedAssetId).toBeUndefined();
    });

    it("auto-creates and links a blank sidebar tab when expanding the sidebar from collapsed with no tabs", async () => {
      useTabStore.setState({
        tabs: [
          {
            id: "db-tab-20",
            type: "query",
            label: "staging-db-01",
            meta: {
              type: "query",
              assetId: 20,
              assetName: "staging-db-01",
              assetIcon: "database",
              assetType: "database",
            },
          },
        ],
        activeTabId: "db-tab-20",
      });

      const { rerender } = render(<SideAssistantPanel collapsed={true} onToggle={() => {}} />);
      expect(useAIStore.getState().sidebarTabs).toHaveLength(0);

      rerender(<SideAssistantPanel collapsed={false} onToggle={() => {}} />);

      await waitFor(() => {
        expect(useAIStore.getState().sidebarTabs).toHaveLength(1);
      });
      const tab = useAIStore.getState().sidebarTabs[0];
      expect(tab.conversationId).toBeNull();
      expect(tab.linkedTabId).toBe("db-tab-20");
      expect(tab.linkedAssetId).toBe(20);
      expect(tab.linkedAssetName).toBe("staging-db-01");
    });

    it("transfers tab link from an older non-synced session when opening a new chat on the same asset tab", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "ssh-tab-10",
            type: "terminal",
            label: "prod-web-01",
            meta: {
              type: "terminal",
              assetId: 10,
              assetName: "prod-web-01",
              assetIcon: "server",
              host: "192.0.2.10",
              port: 22,
              username: "root",
            },
          },
        ],
        activeTabId: "ssh-tab-10",
      });
      useAIStore.setState({
        sidebarTabs: [
          {
            id: "sidebar-older",
            conversationId: 88,
            title: "Older",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
            linkedTabId: "ssh-tab-10",
            linkedAssetId: 10,
            linkedAssetName: "prod-web-01",
            linkedAssetType: "ssh",
            syncTab: false,
          },
        ],
        activeSidebarTabId: "sidebar-older",
      });

      const newTabId = useAIStore.getState().openNewSidebarTab();
      const older = useAIStore.getState().sidebarTabs.find((t) => t.id === "sidebar-older");
      const created = useAIStore.getState().sidebarTabs.find((t) => t.id === newTabId);

      // 旧会话保留资产上下文，新会话直接自动关联当前激活标签
      expect(older?.linkedTabId).toBeNull();
      expect(older?.linkedAssetId).toBe(10);
      expect(created?.linkedTabId).toBe("ssh-tab-10");
      expect(created?.linkedAssetId).toBe(10);
    });

    it("updates an untouched blank tab when switching workspace tabs or clicking new chat, while respecting manual clear and drafts", () => {
      const sshTab = {
        id: "ssh-tab-10",
        type: "terminal" as const,
        label: "prod-web-01",
        meta: {
          type: "terminal" as const,
          assetId: 10,
          assetName: "prod-web-01",
          assetIcon: "server",
          host: "192.0.2.10",
          port: 22,
          username: "root",
        },
      };
      const dbTab = {
        id: "db-tab-20",
        type: "query" as const,
        label: "staging-db-01",
        meta: {
          type: "query" as const,
          assetId: 20,
          assetName: "staging-db-01",
          assetIcon: "database",
          assetType: "database" as const,
        },
      };

      useTabStore.setState({ tabs: [sshTab, dbTab], activeTabId: "ssh-tab-10" });
      const blankId = useAIStore.getState().openNewSidebarTab();
      expect(useAIStore.getState().sidebarTabs.find((t) => t.id === blankId)?.linkedTabId).toBe("ssh-tab-10");

      // 未发送且未输入草稿时，切到另一个资产标签页会自动刷新默认关联
      useTabStore.setState({ activeTabId: "db-tab-20" });
      expect(useAIStore.getState().sidebarTabs.find((t) => t.id === blankId)?.linkedTabId).toBe("db-tab-20");
      expect(useAIStore.getState().sidebarTabs.find((t) => t.id === blankId)?.linkedAssetName).toBe("staging-db-01");

      // 手动清除绑定后，切标签不再覆盖用户选择
      useAIStore.getState().unbindSidebarTab(blankId);
      useTabStore.setState({ activeTabId: "ssh-tab-10" });
      expect(useAIStore.getState().sidebarTabs.find((t) => t.id === blankId)?.linkedAssetId).toBeUndefined();

      // 但显式点击「新对话」会按当前标签重新关联该空白会话
      const reusedId = useAIStore.getState().openNewSidebarTab();
      expect(reusedId).toBe(blankId);
      expect(useAIStore.getState().sidebarTabs.find((t) => t.id === blankId)?.linkedTabId).toBe("ssh-tab-10");

      // 已有草稿时切标签不覆盖当前上下文
      useAIStore.setState((s) => ({
        sidebarTabs: s.sidebarTabs.map((t) =>
          t.id === blankId ? { ...t, uiState: { ...t.uiState, inputDraft: { content: "check nginx" } } } : t
        ),
      }));
      useTabStore.setState({ activeTabId: "db-tab-20" });
      expect(useAIStore.getState().sidebarTabs.find((t) => t.id === blankId)?.linkedTabId).toBe("ssh-tab-10");
    });

    it("lets users toggle auto-link-on-new-chat via the linked asset dropdown", () => {
      useTabStore.setState({
        tabs: [
          {
            id: "ssh-tab-10",
            type: "terminal",
            label: "prod-web-01",
            meta: {
              type: "terminal",
              assetId: 10,
              assetName: "prod-web-01",
              assetIcon: "server",
              host: "192.0.2.10",
              port: 22,
              username: "root",
            },
          },
        ],
        activeTabId: "ssh-tab-10",
      });

      const firstTabId = useAIStore.getState().openNewSidebarTab();
      expect(getAIAutoLinkActiveTab()).toBe(true);
      render(<SideAssistantContextBar conversationId={null} sidebarTabId={firstTabId} />);

      const bar = screen.getByTestId("linked-asset-chip");
      fireEvent.pointerDown(within(bar).getByTestId("linked-asset-menu-trigger"), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByTestId("menu-auto-link"));
      expect(getAIAutoLinkActiveTab()).toBe(false);

      useAIStore.getState().closeSidebarTab(firstTabId);
      const secondTabId = useAIStore.getState().openNewSidebarTab();
      const created = useAIStore.getState().sidebarTabs.find((t) => t.id === secondTabId);
      expect(created?.linkedTabId).toBeUndefined();
      expect(created?.linkedAssetId).toBeUndefined();

      setAIAutoLinkActiveTab(true);
      expect(getAIAutoLinkActiveTab()).toBe(true);
    });
  });
});
