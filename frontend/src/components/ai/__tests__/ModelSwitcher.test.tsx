import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ModelSwitcher } from "@/components/ai/ModelSwitcher";
import { useAIStore } from "@/stores/aiStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { useTabStore } from "@/stores/tabStore";
import { SetConversationModel, SetConversationReasoningEffort } from "../../../../wailsjs/go/ai/AI";
import { ai, conversation_entity } from "../../../../wailsjs/go/models";

function makeProvider(overrides: Partial<ai.AIProviderInfo> & { id: number; name: string }) {
  return ai.AIProviderInfo.createFrom({
    type: "openai",
    apiBase: "https://api.openai.com/v1",
    apiKey: "sk-test",
    model: "gpt-4o",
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
    Model: "gpt-4o",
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

describe("ModelSwitcher", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useSettingsUiStore.setState({ activeTab: "appearance", focusSection: null });
    useAIStore.setState({
      providers: [],
      activeProviderId: 0,
      conversations: [],
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      defaultReasoningEffort: "none",
      lastSelectedModel: null,
    });
  });

  it("returns null when no providers are configured", () => {
    const { container } = render(<ModelSwitcher conversationId={null} hostTabId="sidebar-1" />);
    expect(container.firstChild).toBeNull();
  });

  it("stays visible with a single provider, displays provider and model, and allows shrinking in narrow sidebars", () => {
    const single = makeProvider({
      id: 1,
      name: "OpenAI Official",
      type: "openai_responses",
      model: "gpt-5",
      isActive: true,
    });
    useAIStore.setState({ providers: [single], activeProviderId: 1 });

    render(<ModelSwitcher conversationId={null} hostTabId="sidebar-1" />);

    const trigger = screen.getByTestId("ai-model-switcher");
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveAttribute("data-provider-id", "1");
    expect(trigger).toHaveAttribute("data-model", "gpt-5");
    expect(trigger).toHaveAttribute("title", "OpenAI Official · gpt-5");
    expect(trigger).toHaveTextContent("OpenAI Official");
    expect(trigger).toHaveTextContent("gpt-5");
    expect(trigger).toHaveClass("shrink");
    expect(trigger).not.toHaveClass("shrink-0");
    expect(trigger).toHaveClass("overflow-hidden");
  });

  it("renders distinct provider headers and indented model items without default badges, and supports switching", async () => {
    const user = userEvent.setup();
    const openAI = makeProvider({
      id: 1,
      name: "OpenAI Relay",
      type: "openai_responses",
      model: "gpt-5",
      models: [
        ai.ProviderModelInput.createFrom({ id: "gpt-5", maxOutputTokens: 0, contextWindow: 0 }),
        ai.ProviderModelInput.createFrom({ id: "gpt-4o", maxOutputTokens: 0, contextWindow: 0 }),
      ],
      isActive: true,
    });
    const anthropic = makeProvider({
      id: 2,
      name: "Claude Direct",
      type: "anthropic",
      model: "claude-sonnet-4-6",
      models: [ai.ProviderModelInput.createFrom({ id: "claude-sonnet-4-6", maxOutputTokens: 0, contextWindow: 0 })],
    });
    const conv = makeConversation({
      ID: 10,
      ProviderID: 1,
      ProviderType: "openai_responses",
      Model: "gpt-5",
      ReasoningEffort: "high",
    });

    localStorage.setItem("ai_default_reasoning_effort", "high");
    useAIStore.setState({
      providers: [openAI, anthropic],
      activeProviderId: 1,
      conversations: [conv],
      defaultReasoningEffort: "high",
    });

    render(<ModelSwitcher conversationId={10} hostTabId="ai-10" />);

    await user.click(screen.getByTestId("ai-model-switcher"));

    const groups = screen.getAllByTestId("ai-model-provider-group");
    expect(groups).toHaveLength(2);
    const headers = screen.getAllByTestId("ai-model-provider-header");
    expect(headers).toHaveLength(2);
    expect(headers[0]).toHaveTextContent("OpenAI Relay");
    expect(headers[0]).toHaveTextContent("settings.openaiResponsesShort");
    expect(headers[0].className).toContain("text-[11px]");
    expect(headers[0].className).toContain("text-muted-foreground");
    expect(headers[1]).toHaveTextContent("Claude Direct");
    expect(headers[1]).toHaveTextContent("settings.anthropicShort");

    const options = screen.getAllByTestId("ai-model-option");
    expect(options).toHaveLength(3);
    expect(options[0].className).toContain("pl-6");
    expect(options[0].className).toContain("bg-primary/8");
    expect(options[1].className).toContain("pl-6");
    expect(screen.queryByText("settings.defaultModelBadge")).not.toBeInTheDocument();

    // Switch within same provider from gpt-5 to known non-reasoning model gpt-4o.
    await user.click(options[1]);

    await waitFor(() => {
      expect(SetConversationModel).toHaveBeenCalledWith(10, 1, "gpt-4o");
      expect(SetConversationReasoningEffort).toHaveBeenCalledWith(10, "none");
    });

    const updated = useAIStore.getState().conversations.find((c) => c.ID === 10);
    expect(updated?.Model).toBe("gpt-4o");
    expect(updated?.ProviderID).toBe(1);
    expect(updated?.ReasoningEffort).toBe("none");
    // Auto-reset on non-reasoning model must not overwrite the user's saved default preference.
    expect(localStorage.getItem("ai_default_reasoning_effort")).toBe("high");
    // Selecting a model persists it as the last selected default.
    expect(useAIStore.getState().lastSelectedModel).toEqual({ providerId: 1, model: "gpt-4o" });
    expect(JSON.parse(localStorage.getItem("ai_last_selected_model")!)).toEqual({ providerId: 1, model: "gpt-4o" });
  });

  it("displays displayName when configured, shows muted request ID alongside it, and sends request ID on select", async () => {
    const user = userEvent.setup();
    const anthropic = makeProvider({
      id: 2,
      name: "Claude Gateway",
      type: "anthropic",
      model: "claude-sonnet-4-6",
      models: [
        ai.ProviderModelInput.createFrom({
          id: "claude-sonnet-4-6",
          displayName: "Claude Sonnet 4.6",
          maxOutputTokens: 0,
          contextWindow: 0,
        }),
        ai.ProviderModelInput.createFrom({
          id: "claude-opus-4-6",
          displayName: "Claude Opus 4.6",
          maxOutputTokens: 0,
          contextWindow: 0,
        }),
      ],
    });
    const conv = makeConversation({
      ID: 15,
      ProviderID: 2,
      ProviderType: "anthropic",
      Model: "claude-sonnet-4-6",
    });

    useAIStore.setState({
      providers: [anthropic],
      activeProviderId: 2,
      conversations: [conv],
    });

    render(<ModelSwitcher conversationId={15} hostTabId="ai-15" />);

    const trigger = screen.getByTestId("ai-model-switcher");
    expect(trigger).toHaveTextContent("Claude Sonnet 4.6");
    expect(trigger).toHaveAttribute("data-model", "claude-sonnet-4-6");
    expect(trigger).toHaveAttribute("title", "Claude Gateway · Claude Sonnet 4.6 (claude-sonnet-4-6)");

    await user.click(trigger);

    const options = screen.getAllByTestId("ai-model-option");
    expect(options[0]).toHaveTextContent("Claude Sonnet 4.6");
    expect(options[0]).toHaveTextContent("claude-sonnet-4-6");
    expect(options[1]).toHaveTextContent("Claude Opus 4.6");
    expect(options[1]).toHaveTextContent("claude-opus-4-6");

    await user.click(options[1]);

    await waitFor(() => {
      expect(SetConversationModel).toHaveBeenCalledWith(15, 2, "claude-opus-4-6");
    });
    expect(screen.getByTestId("ai-model-switcher")).toHaveTextContent("Claude Opus 4.6");
    expect(screen.getByTestId("ai-model-switcher")).toHaveAttribute("data-model", "claude-opus-4-6");
  });

  it("distinguishes identical model names across different providers and downgrades max effort off Anthropic", async () => {
    const user = userEvent.setup();
    const providerA = makeProvider({
      id: 1,
      name: "Anthropic Prod",
      type: "anthropic",
      model: "claude-opus-4-6",
      models: [ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 })],
      isActive: true,
    });
    const providerB = makeProvider({
      id: 2,
      name: "Gateway Proxy",
      type: "openai",
      model: "claude-opus-4-6",
      models: [ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 })],
    });
    const conv = makeConversation({
      ID: 20,
      ProviderID: 1,
      ProviderType: "anthropic",
      Model: "claude-opus-4-6",
      ReasoningEffort: "max",
    });

    useAIStore.setState({
      providers: [providerA, providerB],
      activeProviderId: 1,
      conversations: [conv],
    });

    render(<ModelSwitcher conversationId={20} hostTabId="ai-20" />);
    expect(screen.getByTestId("ai-model-switcher")).toHaveAttribute("title", "Anthropic Prod · claude-opus-4-6");

    await user.click(screen.getByTestId("ai-model-switcher"));
    const options = screen.getAllByTestId("ai-model-option");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAttribute("data-provider-id", "1");
    expect(options[1]).toHaveAttribute("data-provider-id", "2");

    await user.click(options[1]);

    await waitFor(() => {
      expect(SetConversationModel).toHaveBeenCalledWith(20, 2, "claude-opus-4-6");
      expect(SetConversationReasoningEffort).toHaveBeenCalledWith(20, "high");
    });

    const updated = useAIStore.getState().conversations.find((c) => c.ID === 20);
    expect(updated?.ProviderID).toBe(2);
    expect(updated?.ProviderType).toBe("openai");
    expect(updated?.ReasoningEffort).toBe("high");
    expect(screen.getByTestId("ai-model-switcher")).toHaveAttribute("title", "Gateway Proxy · claude-opus-4-6");
  });

  it("stores pending provider/model on empty host tab and resets pending reasoning when switching to non-reasoning model", async () => {
    const user = userEvent.setup();
    const provider = makeProvider({
      id: 1,
      name: "OpenAI",
      type: "openai",
      model: "o3",
      models: [
        ai.ProviderModelInput.createFrom({ id: "o3", maxOutputTokens: 0, contextWindow: 0 }),
        ai.ProviderModelInput.createFrom({ id: "gpt-4o-mini", maxOutputTokens: 0, contextWindow: 0 }),
      ],
      isActive: true,
    });

    useAIStore.setState({
      providers: [provider],
      activeProviderId: 1,
      pendingReasoningByTab: { "sidebar-1": "high" },
    });

    render(<ModelSwitcher conversationId={null} hostTabId="sidebar-1" />);

    await user.click(screen.getByTestId("ai-model-switcher"));
    const options = screen.getAllByTestId("ai-model-option");
    await user.click(options[1]);

    expect(SetConversationModel).not.toHaveBeenCalled();
    expect(useAIStore.getState().pendingProviderByTab["sidebar-1"]).toBe(1);
    expect(useAIStore.getState().pendingModelByTab["sidebar-1"]).toBe("gpt-4o-mini");
    expect(useAIStore.getState().pendingReasoningByTab["sidebar-1"]).toBe("none");
    expect(useAIStore.getState().lastSelectedModel).toEqual({ providerId: 1, model: "gpt-4o-mini" });
  });

  it("opens settings tab on the AI providers section even if settings was on another tab", async () => {
    const user = userEvent.setup();
    useTabStore.setState({
      tabs: [
        { id: "settings", type: "page", label: "Settings", meta: { type: "page", pageId: "settings" } },
        { id: "ai-1", type: "ai", label: "Chat", meta: { type: "ai", conversationId: 1, title: "Chat" } },
      ],
      activeTabId: "ai-1",
    });
    useSettingsUiStore.setState({ activeTab: "terminal", focusSection: null });
    useAIStore.setState({
      providers: [makeProvider({ id: 1, name: "OpenAI", isActive: true })],
      activeProviderId: 1,
    });

    render(<ModelSwitcher conversationId={null} hostTabId="sidebar-1" />);
    await user.click(screen.getByTestId("ai-model-switcher"));
    await user.click(screen.getByText("ai.manageModels"));

    expect(useTabStore.getState().tabs.some((tab) => tab.id === "settings")).toBe(true);
    expect(useTabStore.getState().activeTabId).toBe("settings");
    expect(useSettingsUiStore.getState().activeTab).toBe("ai");
    expect(useSettingsUiStore.getState().focusSection).toBe("ai-providers");
  });
});
