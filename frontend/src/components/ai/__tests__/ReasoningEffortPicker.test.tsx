import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReasoningEffortPicker } from "@/components/ai/ReasoningEffortPicker";
import { useAIStore } from "@/stores/aiStore";
import { useTabStore } from "@/stores/tabStore";
import {
  CreateConversation,
  SendAIMessage,
  SetConversationModel,
  SetConversationReasoningEffort,
  UpdateConversationTitle,
  ListConversations,
} from "../../../../wailsjs/go/ai/AI";
import { ai, conversation_entity } from "../../../../wailsjs/go/models";

function makeProvider(overrides: Partial<ai.AIProviderInfo> & { id: number; name: string }) {
  return ai.AIProviderInfo.createFrom({
    type: "openai",
    apiBase: "https://api.openai.com/v1",
    apiKey: "sk-test",
    model: "o3",
    models: [],
    maxOutputTokens: 0,
    contextWindow: 0,
    reasoningEnabled: false,
    reasoningEffort: "none",
    isActive: false,
    extraHeaders: [],
    ...overrides,
  });
}

function makeConversation(overrides: Partial<conversation_entity.Conversation> & { ID: number }) {
  return conversation_entity.Conversation.createFrom({
    Title: "Chat",
    ProviderType: "openai",
    Model: "o3",
    ProviderID: 1,
    ReasoningEffort: "none",
    SessionData: "",
    ExternalSessionID: "",
    WorkDir: "",
    Status: 1,
    Createtime: 0,
    Updatetime: 0,
    ...overrides,
  });
}

describe("ReasoningEffortPicker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      providers: [],
      activeProviderId: 0,
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      defaultReasoningEffort: "none",
      lastSelectedModel: null,
      sidebarTabs: [],
      activeSidebarTabId: null,
    });
  });

  it("returns null when no providers are configured", () => {
    const { container } = render(<ReasoningEffortPicker conversationId={null} hostTabId="sidebar-1" />);
    expect(container.firstChild).toBeNull();
  });

  it("shows OpenAI effort levels without max and highlights trigger when enabled", async () => {
    const user = userEvent.setup();
    const provider = makeProvider({ id: 1, name: "OpenAI", type: "openai_responses", model: "o3", isActive: true });
    const conv = makeConversation({
      ID: 1,
      ProviderID: 1,
      ProviderType: "openai_responses",
      Model: "o3",
      ReasoningEffort: "none",
    });
    useAIStore.setState({ providers: [provider], activeProviderId: 1, conversations: [conv] });

    render(<ReasoningEffortPicker conversationId={1} hostTabId="ai-1" />);

    const trigger = screen.getByTestId("ai-reasoning-effort-picker");
    expect(trigger).toHaveAttribute("data-effort", "none");
    expect(trigger).toHaveTextContent("ai.reasoningEffortDefault");
    expect(trigger.className).toContain("text-muted-foreground");

    await user.click(trigger);

    const options = screen.getAllByTestId("ai-reasoning-effort-option");
    expect(options.map((el) => el.getAttribute("data-effort"))).toEqual(["none", "low", "medium", "high", "xhigh"]);
    // none 不发送思考参数而非关闭思考，选项上要说明由模型默认决定
    expect(options[0]).toHaveTextContent("ai.reasoningEffortDefaultHint");
    expect(options[1]).not.toHaveTextContent("ai.reasoningEffortDefaultHint");
    expect(screen.queryByTestId("ai-reasoning-unsupported-hint")).not.toBeInTheDocument();

    await user.click(options[3]); // high

    await waitFor(() => {
      expect(SetConversationReasoningEffort).toHaveBeenCalledWith(1, "high");
    });
    expect(localStorage.getItem("ai_default_reasoning_effort")).toBe("high");
    expect(useAIStore.getState().conversations[0].ReasoningEffort).toBe("high");
    expect(screen.getByTestId("ai-reasoning-effort-picker")).toHaveAttribute("data-effort", "high");
    expect(screen.getByTestId("ai-reasoning-effort-picker").className).toContain("text-primary");
  });

  it("shows max option for Anthropic protocol", async () => {
    const user = userEvent.setup();
    const provider = makeProvider({
      id: 2,
      name: "Anthropic",
      type: "anthropic",
      model: "claude-opus-4-6",
      isActive: true,
    });
    const conv = makeConversation({
      ID: 2,
      ProviderID: 2,
      ProviderType: "anthropic",
      Model: "claude-opus-4-6",
      ReasoningEffort: "medium",
    });
    useAIStore.setState({ providers: [provider], activeProviderId: 2, conversations: [conv] });

    render(<ReasoningEffortPicker conversationId={2} hostTabId="ai-2" />);
    await user.click(screen.getByTestId("ai-reasoning-effort-picker"));

    const options = screen.getAllByTestId("ai-reasoning-effort-option");
    expect(options.map((el) => el.getAttribute("data-effort"))).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    await user.click(options[5]); // max
    await waitFor(() => {
      expect(SetConversationReasoningEffort).toHaveBeenCalledWith(2, "max");
    });
    expect(useAIStore.getState().conversations[0].ReasoningEffort).toBe("max");
  });

  it("shows soft capability hint for known non-reasoning models without disabling any option", async () => {
    const user = userEvent.setup();
    const provider = makeProvider({ id: 1, name: "Relay", type: "openai", model: "gpt-4o", isActive: true });
    const conv = makeConversation({
      ID: 3,
      ProviderID: 1,
      ProviderType: "openai",
      Model: "gpt-4o",
      ReasoningEffort: "none",
    });
    useAIStore.setState({ providers: [provider], activeProviderId: 1, conversations: [conv] });

    render(<ReasoningEffortPicker conversationId={3} hostTabId="ai-3" />);
    await user.click(screen.getByTestId("ai-reasoning-effort-picker"));

    const hint = screen.getByTestId("ai-reasoning-unsupported-hint");
    expect(hint).toHaveTextContent("ai.reasoningMaybeUnsupportedHint");

    const options = screen.getAllByTestId("ai-reasoning-effort-option");
    for (const option of options) {
      expect(option).not.toHaveAttribute("aria-disabled", "true");
      expect(option).not.toHaveAttribute("data-disabled");
    }

    // Even on a known non-reasoning model name (e.g. a proxy alias), user can still choose medium.
    await user.click(options[2]); // medium
    await waitFor(() => {
      expect(SetConversationReasoningEffort).toHaveBeenCalledWith(3, "medium");
    });
    expect(useAIStore.getState().conversations[0].ReasoningEffort).toBe("medium");
  });

  it("persists pending model and reasoning effort on first send, defaulting to none rather than legacy provider thinking", async () => {
    const provider = makeProvider({
      id: 1,
      name: "Legacy Provider",
      type: "anthropic",
      model: "claude-sonnet-4-6",
      models: [
        ai.ProviderModelInput.createFrom({ id: "claude-sonnet-4-6", maxOutputTokens: 0, contextWindow: 0 }),
        ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 }),
      ],
      reasoningEnabled: true,
      reasoningEffort: "high",
      isActive: true,
    });
    const tabId = "ai-new-101";

    vi.mocked(CreateConversation).mockResolvedValue(
      makeConversation({
        ID: 101,
        Title: "新对话",
        ProviderID: 1,
        ProviderType: "anthropic",
        Model: "claude-sonnet-4-6",
        ReasoningEffort: "",
      })
    );
    vi.mocked(SendAIMessage).mockResolvedValue(undefined);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined);
    vi.mocked(ListConversations).mockResolvedValue([
      makeConversation({
        ID: 101,
        Title: "hello",
        ProviderID: 1,
        ProviderType: "anthropic",
        Model: "claude-sonnet-4-6",
        ReasoningEffort: "none",
      }),
    ]);

    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      providers: [provider],
      activeProviderId: 1,
      defaultReasoningEffort: "none",
    });

    await useAIStore.getState().sendToTab(tabId, "hello");

    expect(SetConversationModel).not.toHaveBeenCalled();
    expect(SetConversationReasoningEffort).toHaveBeenCalledWith(101, "none");
  });

  it("applies pending secondary model and pending reasoning effort when creating a conversation from empty tab", async () => {
    const provider = makeProvider({
      id: 1,
      name: "Anthropic",
      type: "anthropic",
      model: "claude-sonnet-4-6",
      models: [
        ai.ProviderModelInput.createFrom({ id: "claude-sonnet-4-6", maxOutputTokens: 0, contextWindow: 0 }),
        ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 }),
      ],
      isActive: true,
    });
    const tabId = "ai-new-102";

    vi.mocked(CreateConversation).mockResolvedValue(
      makeConversation({
        ID: 102,
        Title: "新对话",
        ProviderID: 1,
        ProviderType: "anthropic",
        Model: "claude-sonnet-4-6",
        ReasoningEffort: "",
      })
    );
    vi.mocked(SendAIMessage).mockResolvedValue(undefined);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined);
    vi.mocked(ListConversations).mockResolvedValue([]);

    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      providers: [provider],
      activeProviderId: 1,
    });

    await useAIStore.getState().selectConversationProvider({
      conversationId: null,
      hostTabId: tabId,
      providerId: 1,
      model: "claude-opus-4-6",
    });
    await useAIStore.getState().selectConversationReasoningEffort({
      conversationId: null,
      hostTabId: tabId,
      effort: "max",
    });

    await useAIStore.getState().sendToTab(tabId, "analyze logs");

    expect(SetConversationModel).toHaveBeenCalledWith(102, 1, "claude-opus-4-6");
    expect(SetConversationReasoningEffort).toHaveBeenCalledWith(102, "max");
    expect(useAIStore.getState().pendingProviderByTab[tabId]).toBeUndefined();
    expect(useAIStore.getState().pendingModelByTab[tabId]).toBeUndefined();
    expect(useAIStore.getState().pendingReasoningByTab[tabId]).toBeUndefined();
  });

  it("falls back to none for defaultReasoningEffort on known non-reasoning model when creating new conversation", async () => {
    const provider = makeProvider({
      id: 1,
      name: "OpenAI",
      type: "openai",
      model: "gpt-4o",
      isActive: true,
    });
    const tabId = "ai-new-103";

    vi.mocked(CreateConversation).mockResolvedValue(
      makeConversation({
        ID: 103,
        Title: "新对话",
        ProviderID: 1,
        ProviderType: "openai",
        Model: "gpt-4o",
        ReasoningEffort: "",
      })
    );
    vi.mocked(SendAIMessage).mockResolvedValue(undefined);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined);
    vi.mocked(ListConversations).mockResolvedValue([]);

    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      providers: [provider],
      activeProviderId: 1,
      defaultReasoningEffort: "high",
    });

    render(<ReasoningEffortPicker conversationId={null} hostTabId={tabId} />);
    expect(screen.getByTestId("ai-reasoning-effort-picker")).toHaveAttribute("data-effort", "none");

    await useAIStore.getState().sendToTab(tabId, "hello");

    expect(SetConversationReasoningEffort).toHaveBeenCalledWith(103, "none");
  });

  it("keeps compact shrink-0 styling and follows lastSelectedModel protocol on blank tabs", async () => {
    const user = userEvent.setup();
    const openAI = makeProvider({ id: 1, name: "OpenAI", type: "openai", model: "o3" });
    const anthropic = makeProvider({
      id: 2,
      name: "Anthropic",
      type: "anthropic",
      model: "claude-opus-4-6",
      models: [ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 })],
    });

    useAIStore.setState({
      providers: [openAI, anthropic],
      activeProviderId: 1,
      lastSelectedModel: { providerId: 2, model: "claude-opus-4-6" },
    });

    render(<ReasoningEffortPicker conversationId={null} hostTabId="sidebar-2" />);

    const trigger = screen.getByTestId("ai-reasoning-effort-picker");
    expect(trigger.className).toContain("shrink-0");
    expect(trigger.className).toContain("px-1.5");

    await user.click(trigger);
    const options = screen.getAllByTestId("ai-reasoning-effort-option");
    expect(options.map((el) => el.getAttribute("data-effort"))).toContain("max");
  });
});
