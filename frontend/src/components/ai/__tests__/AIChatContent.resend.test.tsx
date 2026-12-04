import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { AIChatContent } from "../AIChatContent";
import { useAIStore, type ChatMessage } from "@/stores/aiStore";
import { useAssetStore } from "@/stores/assetStore";
import { useTabStore } from "@/stores/tabStore";
import { SendAIMessage, StopAIGeneration, SaveConversationMessages } from "../../../../wailsjs/go/ai/AI";
import { EventsOn } from "../../../../wailsjs/runtime/runtime";

const editButtonName = /ai\.editMessage|编辑消息|Edit message/i;
const resendButtonName = /ai\.resendMessage|重发消息|Resend message/i;
const resendConfirmTitle = /ai\.resendTitle|重新发送消息|Resend message/i;
const confirmButtonName = /action\.confirm|确认|Confirm/i;

function buildMessage(role: ChatMessage["role"], content: string, options?: Partial<ChatMessage>): ChatMessage {
  return {
    role,
    content,
    blocks: [],
    ...options,
  };
}

function setupConversation({
  conversationId,
  messages,
  sending = false,
}: {
  conversationId: number;
  messages: ChatMessage[];
  sending?: boolean;
}) {
  useAIStore.setState({
    configured: true,
    tabStates: {},
    conversationMessages: { [conversationId]: messages },
    conversationStreaming: { [conversationId]: { sending, pendingQueue: [] } },
    conversations: [],
    sidebarTabs: [],
    activeSidebarTabId: null,
  });
}

describe("AIChatContent edit without changes and resend flows", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("zh-CN");
    localStorage.setItem("language", "zh-CN");
    HTMLElement.prototype.scrollIntoView = vi.fn();

    useAssetStore.setState({ assets: [], groups: [] } as never);
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      configured: true,
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      sidebarTabs: [],
      activeSidebarTabId: null,
    });

    vi.mocked(SendAIMessage).mockResolvedValue(undefined as never);
    vi.mocked(StopAIGeneration).mockResolvedValue(undefined as never);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as never);
    vi.mocked(EventsOn).mockImplementation((() => vi.fn()) as never);
  });

  it("enables the send button immediately after clicking Edit without modifying text", async () => {
    const user = userEvent.setup();
    const conversationId = 301;

    setupConversation({
      conversationId,
      messages: [buildMessage("user", "original prompt"), buildMessage("assistant", "old answer")],
    });

    render(<AIChatContent conversationId={conversationId} />);

    // Initially empty -> send button disabled
    const sendBtn = screen.getByTestId("ai-send-button");
    expect(sendBtn).toBeDisabled();

    // Click Edit on the user message without typing anything
    await user.click(screen.getByRole("button", { name: editButtonName }));

    await waitFor(() => expect(screen.getByTestId("ai-send-button")).toBeEnabled());

    await user.click(screen.getByTestId("ai-send-button"));

    await waitFor(() => expect(SendAIMessage).toHaveBeenCalledTimes(1));
    expect(vi.mocked(SendAIMessage).mock.calls[0]?.[0]).toBe(conversationId);
    const sentMessages = vi.mocked(SendAIMessage).mock.calls[0]?.[1] as Array<{ role: string; content: string }>;
    expect(sentMessages.map((m) => [m.role, m.content])).toEqual([["user", "original prompt"]]);
  });

  it("shows enabled send button while editing even when sending is true", async () => {
    const user = userEvent.setup();
    const conversationId = 302;

    setupConversation({
      conversationId,
      sending: true,
      messages: [
        buildMessage("user", "prompt while streaming"),
        buildMessage("assistant", "partial response", { streaming: true }),
      ],
    });

    render(<AIChatContent conversationId={conversationId} />);

    // Before entering edit mode, stop button is shown
    expect(screen.getByTestId("ai-stop-button")).toBeInTheDocument();

    // Enter edit mode -> send button replaces stop button and is enabled without editing
    await user.click(screen.getByRole("button", { name: editButtonName }));
    await waitFor(() => expect(screen.getByTestId("ai-send-button")).toBeEnabled());

    await user.click(screen.getByTestId("ai-send-button"));

    await waitFor(() => expect(StopAIGeneration).toHaveBeenCalledWith(conversationId));
    await waitFor(() => expect(SendAIMessage).toHaveBeenCalledTimes(1));
  });

  it("prompts for confirmation before resending a user message that has subsequent conversation", async () => {
    const user = userEvent.setup();
    const conversationId = 303;

    setupConversation({
      conversationId,
      messages: [
        buildMessage("user", "first question"),
        buildMessage("assistant", "first answer"),
        buildMessage("user", "second question"),
        buildMessage("assistant", "second answer"),
      ],
    });

    render(<AIChatContent conversationId={conversationId} />);

    await user.click(screen.getAllByRole("button", { name: resendButtonName })[0]);

    // ConfirmDialog should appear and SendAIMessage must not be called yet
    expect(screen.getByText(resendConfirmTitle)).toBeInTheDocument();
    expect(SendAIMessage).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: confirmButtonName }));

    await waitFor(() => expect(SendAIMessage).toHaveBeenCalledTimes(1));
    const sentMessages = vi.mocked(SendAIMessage).mock.calls[0]?.[1] as Array<{ role: string; content: string }>;
    expect(sentMessages.map((m) => [m.role, m.content])).toEqual([["user", "first question"]]);
    await waitFor(() => {
      expect(useAIStore.getState().conversationMessages[conversationId].map((m) => [m.role, m.content])).toEqual([
        ["user", "first question"],
        ["assistant", ""],
      ]);
    });
  });

  it("resends the last user message directly without a confirmation dialog", async () => {
    const user = userEvent.setup();
    const conversationId = 304;

    setupConversation({
      conversationId,
      messages: [
        buildMessage("user", "first question"),
        buildMessage("assistant", "first answer"),
        buildMessage("user", "last question without reply"),
      ],
    });

    render(<AIChatContent conversationId={conversationId} />);

    const resendButtons = screen.getAllByRole("button", { name: resendButtonName });
    await user.click(resendButtons[1]);

    expect(screen.queryByText(resendConfirmTitle)).toBeNull();
    await waitFor(() => expect(SendAIMessage).toHaveBeenCalledTimes(1));
    const sentMessages = vi.mocked(SendAIMessage).mock.calls[0]?.[1] as Array<{ role: string; content: string }>;
    expect(sentMessages.map((m) => [m.role, m.content])).toEqual([
      ["user", "first question"],
      ["assistant", "first answer"],
      ["user", "last question without reply"],
    ]);
  });
});
