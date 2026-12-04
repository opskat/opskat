import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SideAssistantContextBar } from "../SideAssistantContextBar";
import { useAIStore, type ChatMessage, type SidebarAITab } from "@/stores/aiStore";
import { useTabStore } from "@/stores/tabStore";
import { useAssetStore } from "@/stores/assetStore";
import { buildMentionXml } from "@/lib/mentionXml";
import { asset_entity, conversation_entity } from "../../../../wailsjs/go/models";

const baseSidebarTab: SidebarAITab = {
  id: "s1",
  conversationId: 1,
  title: "会话",
  createdAt: 1,
  uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
};

describe("SideAssistantContextBar inline linked asset", () => {
  beforeEach(() => {
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAssetStore.setState({ assets: [] });
    useAIStore.setState({
      conversations: [new conversation_entity.Conversation({ ID: 1, Title: "会话" })],
      conversationMessages: {},
      sidebarTabs: [baseSidebarTab],
      activeSidebarTabId: "s1",
    });
  });

  it("renders inline linked asset picker directly without a collapse toggle", () => {
    render(<SideAssistantContextBar conversationId={1} sidebarTabId="s1" />);
    expect(screen.queryByTestId("context-disclosure")).toBeNull();
    expect(screen.getByTestId("linked-asset-menu-trigger")).toHaveTextContent("ai.sidebar.linkedAsset.pickPlaceholder");
    expect(screen.queryByTestId("references-row")).toBeNull();
  });

  it("allows picking and binding a linked tab on a new unsent blank sidebar session", () => {
    useAssetStore.setState({ assets: [new asset_entity.Asset({ ID: 10, Name: "prod-web", Type: "ssh" })] });
    useTabStore.setState({
      tabs: [
        {
          id: "tab-10",
          type: "terminal",
          label: "prod-web",
          meta: {
            type: "terminal",
            assetId: 10,
            assetName: "prod-web",
            assetIcon: "server",
            host: "10.0.0.1",
            port: 22,
            username: "root",
          },
        },
      ],
      activeTabId: "tab-10",
    });
    useAIStore.setState({
      sidebarTabs: [{ ...baseSidebarTab, conversationId: null, title: "New conversation" }],
      activeSidebarTabId: "s1",
    });

    render(<SideAssistantContextBar conversationId={null} sidebarTabId="s1" />);

    expect(screen.getByText("ai.newConversation")).toBeInTheDocument();
    expect(screen.queryByLabelText("ai.renameConversation")).toBeNull();

    const trigger = screen.getByTestId("linked-asset-menu-trigger");
    expect(trigger).toBeInTheDocument();
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByTestId("menu-tab-tab-10"));

    const tab = useAIStore.getState().sidebarTabs.find((t) => t.id === "s1");
    expect(tab?.linkedTabId).toBe("tab-10");
    expect(tab?.linkedAssetId).toBe(10);
    expect(screen.getByTestId("linked-asset-menu-trigger")).toHaveTextContent("prod-web");
  });

  it("shows noConversation only when both sidebarTabId and conversationId are absent", () => {
    render(<SideAssistantContextBar conversationId={null} sidebarTabId={null} />);
    expect(screen.getByText("ai.sidebar.noConversation")).toBeInTheDocument();
    expect(screen.queryByTestId("linked-asset-menu-trigger")).toBeNull();
  });

  it("renders ReferencesRow below header only when extra references exist", () => {
    useAIStore.setState({
      sidebarTabs: [
        {
          ...baseSidebarTab,
          linkedTabId: "tab-10",
          linkedAssetId: 10,
          linkedAssetName: "prod-web",
          linkedAssetType: "ssh",
        },
      ],
      conversationMessages: {
        1: [
          {
            role: "user",
            content: `${buildMentionXml({ assetId: 10, name: "prod-web", type: "ssh" })} ${buildMentionXml({
              assetId: 11,
              name: "redis-1",
              type: "redis",
            })}`,
            blocks: [],
          } satisfies ChatMessage,
        ],
      },
    });

    render(<SideAssistantContextBar conversationId={1} sidebarTabId="s1" />);
    expect(screen.getByTestId("linked-asset-menu-trigger")).toHaveTextContent("prod-web");
    expect(screen.getByTestId("references-row")).toBeInTheDocument();
    expect(screen.getByText("redis-1")).toBeInTheDocument();
  });
});
