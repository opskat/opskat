/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../i18n", () => ({
  default: { t: (key: string, fallback: string) => fallback || key },
}));

import {
  useAIStore,
  getAISendOnEnter,
  setAISendOnEnter,
  loadLastSelectedModel,
  resolveConversationSelection,
} from "../stores/aiStore";
import { useTabStore, type AITabMeta } from "../stores/tabStore";
import { CreateConversation, SetConversationModel, SetConversationPermissionMode } from "../../wailsjs/go/ai/AI";
import { GetCommandReviewSettings } from "../../wailsjs/go/system/System";
import { ai, conversation_entity } from "../../wailsjs/go/models";
import {
  GetActiveAIProvider,
  ListConversations,
  DeleteConversation,
  LoadConversationMessages,
  SendAIMessage,
  StopAIGeneration,
  SaveConversationMessages,
  UpdateConversationTitle,
  RemoveQueuedAIMessage,
  ClearQueuedAIMessages,
  QueueAIMessage,
} from "../../wailsjs/go/ai/AI";
import { EventsOn } from "../../wailsjs/runtime/runtime";

async function waitForStoreCondition(predicate: () => boolean, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitForStoreCondition: timed out");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

function createTabState() {
  return {
    inputDraft: { content: "" },
    scrollTop: 0,
    editTarget: null,
  };
}

describe("aiStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      configured: false,
      providers: [],
      activeProviderId: 0,
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      lastSelectedModel: null,
    });
  });

  describe("checkConfigured", () => {
    it("sets configured=true when active provider exists", async () => {
      vi.mocked(GetActiveAIProvider).mockResolvedValue({ id: 1, name: "test", type: "openai" } as any);

      await useAIStore.getState().checkConfigured();

      expect(useAIStore.getState().configured).toBe(true);
    });

    it("sets configured=false when no active provider", async () => {
      vi.mocked(GetActiveAIProvider).mockResolvedValue(null as any);

      await useAIStore.getState().checkConfigured();

      expect(useAIStore.getState().configured).toBe(false);
    });

    it("sets configured=false on error", async () => {
      vi.mocked(GetActiveAIProvider).mockRejectedValue(new Error("fail"));

      await useAIStore.getState().checkConfigured();

      expect(useAIStore.getState().configured).toBe(false);
    });
  });

  describe("fetchConversations", () => {
    it("stores conversations from backend", async () => {
      vi.mocked(ListConversations).mockResolvedValue([{ ID: 1, Title: "Chat 1" }] as any);

      await useAIStore.getState().fetchConversations();

      expect(useAIStore.getState().conversations).toHaveLength(1);
    });

    it("handles error gracefully", async () => {
      vi.mocked(ListConversations).mockRejectedValue(new Error("fail"));

      await useAIStore.getState().fetchConversations();

      expect(useAIStore.getState().conversations).toEqual([]);
    });

    it("keeps the latest successful result when a later overlapping refresh fails", async () => {
      let resolveFirstFetch: ((value: any) => void) | undefined;
      vi.mocked(ListConversations)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirstFetch = resolve;
            }) as any
        )
        .mockRejectedValueOnce(new Error("later refresh failed"));

      useAIStore.setState({
        conversations: [{ ID: 0, Title: "旧会话", Updatetime: 0 } as any],
      });

      const firstFetch = useAIStore.getState().fetchConversations();
      const secondFetch = useAIStore.getState().fetchConversations();

      await secondFetch;
      resolveFirstFetch?.([{ ID: 8, Title: "新会话", Updatetime: 1 }] as any);
      await firstFetch;

      expect(useAIStore.getState().conversations.map((conv) => conv.ID)).toEqual([8]);
      expect(useAIStore.getState().conversations[0]?.Title).toBe("新会话");
    });
  });

  describe("deleteConversation", () => {
    it("calls backend and refreshes conversations", async () => {
      vi.mocked(DeleteConversation).mockResolvedValue(undefined as any);
      vi.mocked(ListConversations).mockResolvedValue([]);

      useAIStore.setState({ conversations: [{ ID: 1, Title: "Chat 1" }] as any });

      await useAIStore.getState().deleteConversation(1);

      expect(DeleteConversation).toHaveBeenCalledWith(1);
      expect(ListConversations).toHaveBeenCalled();
    });

    it("closes associated tab if open", async () => {
      vi.mocked(DeleteConversation).mockResolvedValue(undefined as any);
      vi.mocked(ListConversations).mockResolvedValue([]);

      useTabStore.setState({
        tabs: [{ id: "ai-1", type: "ai", label: "Chat 1", meta: { type: "ai", conversationId: 1, title: "Chat 1" } }],
        activeTabId: "ai-1",
      });

      await useAIStore.getState().deleteConversation(1);

      expect(useTabStore.getState().tabs).toHaveLength(0);
    });

    it("keeps a deleted conversation removed locally when the follow-up refresh fails", async () => {
      vi.mocked(DeleteConversation).mockResolvedValue(undefined as any);
      vi.mocked(ListConversations).mockRejectedValue(new Error("refresh failed"));

      useAIStore.setState({
        conversations: [
          { ID: 1, Title: "Chat 1", Updatetime: 0 } as any,
          { ID: 2, Title: "Chat 2", Updatetime: 0 } as any,
        ],
        sidebarTabs: [
          {
            id: "sidebar-1",
            conversationId: 1,
            title: "Chat 1",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
          },
        ],
        activeSidebarTabId: "sidebar-1",
        conversationMessages: {
          1: [{ role: "user", content: "hello", blocks: [] }],
          2: [{ role: "user", content: "world", blocks: [] }],
        },
        conversationStreaming: {
          1: { sending: false, pendingQueue: [] },
          2: { sending: false, pendingQueue: [] },
        },
      });

      await useAIStore.getState().deleteConversation(1);

      expect(useAIStore.getState().conversations.map((conv) => conv.ID)).toEqual([2]);
      expect(useAIStore.getState().sidebarTabs).toEqual([]);
      expect(useAIStore.getState().conversationMessages[1]).toBeUndefined();
      expect(useAIStore.getState().conversationStreaming[1]).toBeUndefined();
    });
  });

  describe("renameConversation", () => {
    it("normalizes the title and syncs sidebar/main AI hosts optimistically", async () => {
      vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
      vi.mocked(ListConversations).mockResolvedValue([{ ID: 9, Title: "新标题", Updatetime: 10 }] as any);

      useTabStore.setState({
        tabs: [{ id: "ai-9", type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 9, title: "旧标题" } }],
        activeTabId: "ai-9",
      });
      useAIStore.setState({
        conversations: [{ ID: 9, Title: "旧标题", Updatetime: 0 } as any],
        sidebarTabs: [
          {
            id: "sidebar-9",
            conversationId: 9,
            title: "旧标题",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
          },
        ],
        activeSidebarTabId: "sidebar-9",
      });

      const renamed = await useAIStore.getState().renameConversation(9, "  新标题  ");

      expect(renamed).toBe(true);
      expect(UpdateConversationTitle).toHaveBeenCalledWith(9, "新标题");
      expect(useAIStore.getState().conversations.find((conv) => conv.ID === 9)?.Title).toBe("新标题");
      expect(useAIStore.getState().sidebarTabs.find((tab) => tab.id === "sidebar-9")?.title).toBe("新标题");
      expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-9")?.label).toBe("新标题");
      expect((useTabStore.getState().tabs.find((tab) => tab.id === "ai-9")?.meta as AITabMeta)?.title).toBe("新标题");
    });

    it("rolls back the optimistic title when backend rename fails", async () => {
      vi.mocked(UpdateConversationTitle).mockRejectedValue(new Error("fail"));

      useTabStore.setState({
        tabs: [{ id: "ai-3", type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 3, title: "旧标题" } }],
        activeTabId: "ai-3",
      });
      useAIStore.setState({
        conversations: [{ ID: 3, Title: "旧标题", Updatetime: 0 } as any],
        sidebarTabs: [
          {
            id: "sidebar-3",
            conversationId: 3,
            title: "旧标题",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
          },
        ],
      });

      const renamed = await useAIStore.getState().renameConversation(3, "新标题");

      expect(renamed).toBe(false);
      expect(useAIStore.getState().conversations.find((conv) => conv.ID === 3)?.Title).toBe("旧标题");
      expect(useAIStore.getState().sidebarTabs.find((tab) => tab.id === "sidebar-3")?.title).toBe("旧标题");
      expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-3")?.label).toBe("旧标题");
      expect((useTabStore.getState().tabs.find((tab) => tab.id === "ai-3")?.meta as AITabMeta)?.title).toBe("旧标题");
    });

    it("keeps the optimistic title when backend rename succeeds but the refresh fails", async () => {
      vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
      vi.mocked(ListConversations).mockRejectedValue(new Error("refresh failed"));

      useTabStore.setState({
        tabs: [{ id: "ai-5", type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 5, title: "旧标题" } }],
        activeTabId: "ai-5",
      });
      useAIStore.setState({
        conversations: [{ ID: 5, Title: "旧标题", Updatetime: 0 } as any],
        sidebarTabs: [
          {
            id: "sidebar-5",
            conversationId: 5,
            title: "旧标题",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
          },
        ],
      });

      const renamed = await useAIStore.getState().renameConversation(5, "新标题");

      expect(renamed).toBe(true);
      expect(useAIStore.getState().conversations.find((conv) => conv.ID === 5)?.Title).toBe("新标题");
      expect(useAIStore.getState().sidebarTabs.find((tab) => tab.id === "sidebar-5")?.title).toBe("新标题");
      expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-5")?.label).toBe("新标题");
      expect((useTabStore.getState().tabs.find((tab) => tab.id === "ai-5")?.meta as AITabMeta)?.title).toBe("新标题");
    });

    it("rejects an overlapping rename for the same conversation while the first one is in flight", async () => {
      let resolveFirstRename: ((value: any) => void) | undefined;
      vi.mocked(UpdateConversationTitle).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRename = resolve;
          }) as any
      );

      useTabStore.setState({
        tabs: [{ id: "ai-6", type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 6, title: "旧标题" } }],
        activeTabId: "ai-6",
      });
      useAIStore.setState({
        conversations: [{ ID: 6, Title: "旧标题", Updatetime: 0 } as any],
      });

      const firstRename = useAIStore.getState().renameConversation(6, "第一次标题");
      const secondRename = useAIStore.getState().renameConversation(6, "第二次标题");

      expect(await secondRename).toBe(false);
      resolveFirstRename?.(undefined);
      await firstRename;

      expect(useAIStore.getState().conversations.find((conv) => conv.ID === 6)?.Title).toBe("第一次标题");
      expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-6")?.label).toBe("第一次标题");
      expect((useTabStore.getState().tabs.find((tab) => tab.id === "ai-6")?.meta as AITabMeta)?.title).toBe(
        "第一次标题"
      );
    });

    it("ignores a stale fetchConversations result that returns after a rename starts", async () => {
      let resolveStaleFetch: ((value: any) => void) | undefined;
      vi.mocked(ListConversations)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStaleFetch = resolve;
            }) as any
        )
        .mockResolvedValueOnce([{ ID: 7, Title: "新标题", Updatetime: 10 }] as any);
      vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);

      useTabStore.setState({
        tabs: [{ id: "ai-7", type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 7, title: "旧标题" } }],
        activeTabId: "ai-7",
      });
      useAIStore.setState({
        conversations: [{ ID: 7, Title: "旧标题", Updatetime: 0 } as any],
        sidebarTabs: [
          {
            id: "sidebar-7",
            conversationId: 7,
            title: "旧标题",
            createdAt: 1,
            uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
          },
        ],
      });

      const staleFetch = useAIStore.getState().fetchConversations();
      const rename = useAIStore.getState().renameConversation(7, "新标题");

      await rename;
      resolveStaleFetch?.([{ ID: 7, Title: "旧标题", Updatetime: 1 }] as any);
      await staleFetch;

      expect(useAIStore.getState().conversations.find((conv) => conv.ID === 7)?.Title).toBe("新标题");
      expect(useAIStore.getState().sidebarTabs.find((tab) => tab.id === "sidebar-7")?.title).toBe("新标题");
      expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-7")?.label).toBe("新标题");
      expect((useTabStore.getState().tabs.find((tab) => tab.id === "ai-7")?.meta as AITabMeta)?.title).toBe("新标题");
    });
  });

  describe("openNewConversationTab", () => {
    it("creates a new AI tab with a placeholder tabStates entry", () => {
      const tabId = useAIStore.getState().openNewConversationTab();

      expect(tabId).toMatch(/^ai-new-/);
      expect(useTabStore.getState().tabs).toHaveLength(1);
      expect(useTabStore.getState().tabs[0].type).toBe("ai");
      // tabStates entry exists as a UI placeholder (no more messages/sending/pendingQueue).
      expect(useAIStore.getState().tabStates[tabId]).toBeDefined();
    });
  });

  describe("openConversationTab", () => {
    it("activates existing tab if conversation is already open", async () => {
      useTabStore.setState({
        tabs: [{ id: "ai-1", type: "ai", label: "Chat", meta: { type: "ai", conversationId: 1, title: "Chat" } }],
        activeTabId: null,
      });

      const tabId = await useAIStore.getState().openConversationTab(1);

      expect(tabId).toBe("ai-1");
      expect(useTabStore.getState().activeTabId).toBe("ai-1");
    });

    it("creates new tab and loads messages for new conversation", async () => {
      useAIStore.setState({
        conversations: [{ ID: 2, Title: "Old Chat" }] as any,
      });
      vi.mocked(LoadConversationMessages).mockResolvedValue([{ role: "user", content: "Hello", blocks: [] }] as any);

      const tabId = await useAIStore.getState().openConversationTab(2);

      expect(tabId).toBe("ai-2");
      expect(useTabStore.getState().tabs).toHaveLength(1);
      const msgs = useAIStore.getState().conversationMessages[2];
      expect(msgs).toHaveLength(1);
      expect(msgs[0].role).toBe("user");
    });

    it("reuses in-memory live state without reloading or clearing the queue", async () => {
      useAIStore.setState({
        conversations: [{ ID: 3, Title: "Live Chat" }] as any,
        conversationMessages: {
          3: [
            { role: "user", content: "Hello", blocks: [] },
            { role: "assistant", content: "partial", blocks: [], streaming: true },
          ],
        },
        conversationStreaming: {
          3: { sending: true, pendingQueue: [{ id: "q1", text: "queued-1" }] },
        },
      });

      const tabId = await useAIStore.getState().openConversationTab(3);

      expect(tabId).toBe("ai-3");
      expect(LoadConversationMessages).not.toHaveBeenCalled();
      expect(useAIStore.getState().conversationMessages[3][1].content).toBe("partial");
      expect(useAIStore.getState().conversationStreaming[3]).toEqual({
        sending: true,
        pendingQueue: [{ id: "q1", text: "queued-1" }],
      });
    });
  });

  describe("isAnySending", () => {
    it("returns false when no conversations are sending", () => {
      useAIStore.setState({
        conversationStreaming: {
          1: { sending: false, pendingQueue: [] },
          2: { sending: false, pendingQueue: [] },
        },
      });
      expect(useAIStore.getState().isAnySending()).toBe(false);
    });

    it("returns true when any conversation is sending", () => {
      useAIStore.setState({
        conversationStreaming: {
          1: { sending: false, pendingQueue: [] },
          2: { sending: true, pendingQueue: [] },
        },
      });
      expect(useAIStore.getState().isAnySending()).toBe(true);
    });
  });
});

describe("AI Send on Enter settings", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to true when no localStorage value", () => {
    expect(getAISendOnEnter()).toBe(true);
  });

  it("returns stored value", () => {
    localStorage.setItem("ai_send_on_enter", "false");
    expect(getAISendOnEnter()).toBe(false);
  });

  it("setAISendOnEnter persists and dispatches event", () => {
    const handler = vi.fn();
    window.addEventListener("ai-send-on-enter-change", handler);

    setAISendOnEnter(false);

    expect(localStorage.getItem("ai_send_on_enter")).toBe("false");
    expect(handler).toHaveBeenCalledTimes(1);

    window.removeEventListener("ai-send-on-enter-change", handler);
  });
});

describe("conversationMessages (Phase 1)", () => {
  beforeEach(() => {
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      configured: false,
      conversationMessages: {},
      conversationStreaming: {},
    });
  });

  it("getMessagesByConversationId returns empty array when no conversation", () => {
    const store = useAIStore.getState();
    expect(store.getMessagesByConversationId(999)).toEqual([]);
  });

  it("getMessagesByConversationId returns messages when set", () => {
    useAIStore.setState({
      conversationMessages: {
        42: [{ role: "user", content: "hi", blocks: [] }],
      },
    });
    const store = useAIStore.getState();
    expect(store.getMessagesByConversationId(42)).toHaveLength(1);
    expect(store.getMessagesByConversationId(42)[0].content).toBe("hi");
  });

  it("getStreamingByConversationId returns default when not sending", () => {
    const store = useAIStore.getState();
    expect(store.getStreamingByConversationId(42)).toEqual({ sending: false, pendingQueue: [] });
  });

  it("getStreamingByConversationId reflects streaming state", () => {
    useAIStore.setState({
      conversationStreaming: {
        42: {
          sending: true,
          pendingQueue: [
            { id: "pq1", text: "q1" },
            { id: "pq2", text: "q2" },
          ],
        },
      },
    });
    expect(useAIStore.getState().getStreamingByConversationId(42)).toEqual({
      sending: true,
      pendingQueue: [
        { id: "pq1", text: "q1" },
        { id: "pq2", text: "q2" },
      ],
    });
  });

  it("removeFromQueue removes only backend-confirmed pending steer", async () => {
    vi.mocked(RemoveQueuedAIMessage).mockResolvedValueOnce(true as any);
    useAIStore.setState({
      conversationStreaming: {
        42: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "first" },
            { id: "q2", text: "second" },
          ],
        },
      },
    });

    await useAIStore.getState().removeFromQueue(42, 1);

    expect(RemoveQueuedAIMessage).toHaveBeenCalledWith(42, "q2");
    expect(useAIStore.getState().conversationStreaming[42].pendingQueue).toEqual([{ id: "q1", text: "first" }]);
  });

  it("removeFromQueue keeps local queue when backend says the steer was already consumed", async () => {
    vi.mocked(RemoveQueuedAIMessage).mockResolvedValueOnce(false as any);
    useAIStore.setState({
      conversationStreaming: {
        42: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "first" },
            { id: "q2", text: "second" },
          ],
        },
      },
    });

    await useAIStore.getState().removeFromQueue(42, 1);

    expect(useAIStore.getState().conversationStreaming[42].pendingQueue).toEqual([
      { id: "q1", text: "first" },
      { id: "q2", text: "second" },
    ]);
  });

  it("clearQueue removes only ids confirmed by backend", async () => {
    vi.mocked(ClearQueuedAIMessages).mockResolvedValueOnce(["q1"] as any);
    useAIStore.setState({
      conversationStreaming: {
        42: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "first" },
            { id: "q2", text: "second" },
          ],
        },
      },
    });

    await useAIStore.getState().clearQueue(42);

    expect(ClearQueuedAIMessages).toHaveBeenCalledWith(42);
    expect(useAIStore.getState().conversationStreaming[42].pendingQueue).toEqual([{ id: "q2", text: "second" }]);
  });

  it("sendToTab writes only to conversationMessages for an existing conversation", async () => {
    const tabId = "ai-42";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 42, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
    });

    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);

    await useAIStore.getState().sendToTab(tabId, "hello");

    const cms = useAIStore.getState().conversationMessages[42];
    expect(cms.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["hello"]);
  });

  it("sendToTab syncs local and backend titles for the first user message", async () => {
    const tabId = "ai-52";
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 52, title: "旧标题" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversations: [{ ID: 52, Title: "旧标题", Updatetime: 0 } as any],
      conversationMessages: { 52: [] },
      conversationStreaming: { 52: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "first prompt");

    expect(UpdateConversationTitle).toHaveBeenCalledWith(52, "first prompt");
    expect(useAIStore.getState().conversations.find((conv) => conv.ID === 52)?.Title).toBe("first prompt");
    expect(useTabStore.getState().tabs.find((tab) => tab.id === tabId)?.label).toBe("first prompt");
  });

  it("sendToTab does not wait for list refresh before sending the first message", async () => {
    const tabId = "ai-54";
    let resolveRefresh: ((value: any) => void) | undefined;
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }) as any
    );
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "旧标题", meta: { type: "ai", conversationId: 54, title: "旧标题" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversations: [{ ID: 54, Title: "旧标题", Updatetime: 0 } as any],
      conversationMessages: { 54: [] },
      conversationStreaming: { 54: { sending: false, pendingQueue: [] } },
    });

    const callsBeforeSend = vi.mocked(SendAIMessage).mock.calls.length;
    const sendPromise = useAIStore.getState().sendToTab(tabId, "first prompt");

    await waitForStoreCondition(() => vi.mocked(SendAIMessage).mock.calls.length === callsBeforeSend + 1);
    expect(UpdateConversationTitle).toHaveBeenCalledWith(54, "first prompt");

    resolveRefresh?.([{ ID: 54, Title: "first prompt", Updatetime: 1 }] as any);
    await sendPromise;
  });

  it("newly created AI tabs refresh conversations only once on the first send", async () => {
    const tabId = "ai-new-70";
    vi.mocked(CreateConversation).mockResolvedValue({ ID: 70, Title: "新对话", Updatetime: 0 } as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockResolvedValue([{ ID: 70, Title: "first prompt", Updatetime: 1 }] as any);
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      conversations: [],
    });

    const callsBeforeSend = vi.mocked(ListConversations).mock.calls.length;
    await useAIStore.getState().sendToTab(tabId, "first prompt");

    expect(vi.mocked(ListConversations).mock.calls.length - callsBeforeSend).toBe(1);
  });

  it("sendToTab rolls back the tab title when the first-send rename fails for a newly bound conversation", async () => {
    const tabId = "ai-new-53";
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockRejectedValue(new Error("rename failed"));
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: 53, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      conversations: [],
      conversationMessages: { 53: [] },
      conversationStreaming: { 53: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "first prompt");

    expect(UpdateConversationTitle).toHaveBeenCalledWith(53, "first prompt");
    expect(useTabStore.getState().tabs.find((tab) => tab.id === tabId)?.label).toBe("新对话");
    expect((useTabStore.getState().tabs.find((tab) => tab.id === tabId)?.meta as AITabMeta | undefined)?.title).toBe(
      "新对话"
    );
  });

  it("keeps a newly created conversation in the list when the first-send rename fails", async () => {
    const tabId = "ai-new-71";
    vi.mocked(CreateConversation).mockResolvedValue({ ID: 71, Title: "新对话", Updatetime: 0 } as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockRejectedValue(new Error("rename failed"));
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      conversations: [],
    });

    await useAIStore.getState().sendToTab(tabId, "first prompt");

    expect(useAIStore.getState().conversations.find((conv) => conv.ID === 71)?.Title).toBe("新对话");
    expect(vi.mocked(SendAIMessage).mock.calls.at(-1)?.[0]).toBe(71);
  });
  it("event listener is keyed by conversationId, not tabId", async () => {
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(EventsOn).mockReturnValue(() => {});

    const tabId = "ai-77";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 77, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({ tabStates: { [tabId]: createTabState() } });

    await useAIStore.getState().sendToTab(tabId, "hi");

    const onCalls = vi.mocked(EventsOn).mock.calls;
    const eventNames = onCalls.map((c) => c[0]);
    expect(eventNames).toContain("ai:event:77");
  });
});

describe("sidebar state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      sidebarTabs: [],
      activeSidebarTabId: null,
    });
  });

  const buildSidebarTab = (id: string, conversationId: number | null, title = "新对话") => ({
    id,
    conversationId,
    title,
    createdAt: 1,
    uiState: {
      inputDraft: { content: "" },
      scrollTop: 0,
      editTarget: null,
    },
  });

  it("openNewSidebarTab creates a blank active tab and persists the new storage keys", () => {
    const tabId = useAIStore.getState().openNewSidebarTab();
    expect(useAIStore.getState().activeSidebarTabId).toBe(tabId);
    expect(useAIStore.getState().sidebarTabs).toHaveLength(1);
    expect(useAIStore.getState().sidebarTabs[0].conversationId).toBeNull();
    expect(localStorage.getItem("ai_sidebar_tabs")).toContain(tabId);
    expect(localStorage.getItem("ai_sidebar_active_tab_id")).toBe(tabId);
  });

  it("openNewSidebarTab focuses the existing blank tab instead of creating a duplicate", () => {
    useAIStore.setState({
      sidebarTabs: [buildSidebarTab("sidebar-blank", null), buildSidebarTab("sidebar-42", 42, "Conv 42")],
      activeSidebarTabId: "sidebar-42",
    });

    const tabId = useAIStore.getState().openNewSidebarTab();

    expect(tabId).toBe("sidebar-blank");
    expect(useAIStore.getState().sidebarTabs).toHaveLength(2);
    expect(useAIStore.getState().activeSidebarTabId).toBe("sidebar-blank");
  });

  it("openSidebarConversationInSidebar loads messages and reuses an existing host", async () => {
    useAIStore.setState({
      conversations: [{ ID: 42, Title: "Conv 42", Updatetime: 0 } as any],
    });
    vi.mocked(LoadConversationMessages).mockResolvedValue([
      { role: "user", content: "hi", blocks: [] },
      { role: "assistant", content: "hello", blocks: [] },
    ] as any);

    const firstTabId = useAIStore.getState().openSidebarConversationInSidebar(42);
    const reusedTabId = useAIStore
      .getState()
      .openSidebarConversationInSidebar(42, { activate: false, reuseIfOpen: true });

    await waitForStoreCondition(() => useAIStore.getState().conversationMessages[42] !== undefined);

    expect(reusedTabId).toBe(firstTabId);
    expect(useAIStore.getState().sidebarTabs).toHaveLength(1);
    expect(LoadConversationMessages).toHaveBeenCalledWith(42);
    expect(useAIStore.getState().conversationMessages[42]).toHaveLength(2);
    expect(useAIStore.getState().conversationStreaming[42]).toEqual({ sending: false, pendingQueue: [] });
  });

  it("openSidebarConversationInSidebar can create another host for the same conversation", async () => {
    useAIStore.setState({
      conversations: [{ ID: 42, Title: "Conv 42", Updatetime: 0 } as any],
      sidebarTabs: [buildSidebarTab("sidebar-42-a", 42, "Conv 42")],
      activeSidebarTabId: "sidebar-42-a",
    });
    vi.mocked(LoadConversationMessages).mockResolvedValue([{ role: "user", content: "hi", blocks: [] }] as any);

    const newTabId = useAIStore
      .getState()
      .openSidebarConversationInSidebar(42, { activate: false, reuseIfOpen: false });

    await waitForStoreCondition(() => useAIStore.getState().sidebarTabs.length === 2);

    expect(newTabId).not.toBe("sidebar-42-a");
    expect(useAIStore.getState().sidebarTabs.filter((tab) => tab.conversationId === 42)).toHaveLength(2);
    expect(useAIStore.getState().activeSidebarTabId).toBe("sidebar-42-a");
  });

  it("fetchConversations loads messages for sidebar-bound conv restored from localStorage", async () => {
    vi.mocked(ListConversations).mockResolvedValue([{ ID: 7, Title: "Restored", Updatetime: 0 }] as any);
    vi.mocked(LoadConversationMessages).mockResolvedValue([
      { role: "user", content: "from backend", blocks: [] },
    ] as any);
    useAIStore.setState({
      sidebarTabs: [buildSidebarTab("sidebar-7", 7, "Restored")],
      activeSidebarTabId: "sidebar-7",
      conversationMessages: {},
      conversationStreaming: {},
    });

    await useAIStore.getState().fetchConversations();
    await waitForStoreCondition(() => useAIStore.getState().conversationMessages[7] !== undefined);

    expect(LoadConversationMessages).toHaveBeenCalledWith(7);
    expect(useAIStore.getState().conversationMessages[7]).toHaveLength(1);
  });

  it("validateSidebarTabs removes deleted conversations but keeps blank tabs", () => {
    useAIStore.setState({
      sidebarTabs: [buildSidebarTab("dead", 999, "gone"), buildSidebarTab("blank", null)],
      activeSidebarTabId: "dead",
      conversations: [{ ID: 1, Title: "t", Updatetime: 0 } as any],
    });

    useAIStore.getState().validateSidebarTabs();

    expect(useAIStore.getState().sidebarTabs.map((tab) => tab.id)).toEqual(["blank"]);
    expect(useAIStore.getState().activeSidebarTabId).toBe("blank");
  });

  it("bindSidebarTabToConversation reuses an existing sidebar host instead of duplicating", () => {
    useAIStore.setState({
      sidebarTabs: [buildSidebarTab("sidebar-a", 1, "A"), buildSidebarTab("sidebar-b", null)],
      activeSidebarTabId: "sidebar-b",
      conversations: [{ ID: 1, Title: "t", Updatetime: 0 } as any],
    });
    const reusedId = useAIStore.getState().bindSidebarTabToConversation("sidebar-b", 1);
    expect(reusedId).toBe("sidebar-a");
    expect(useAIStore.getState().sidebarTabs).toHaveLength(2);
    expect(useAIStore.getState().activeSidebarTabId).toBe("sidebar-a");
  });

  it("sendFromSidebarTab lazily creates a conversation and syncs the title on first send", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(CreateConversation).mockResolvedValue({ ID: 89, Title: "旧标题", Updatetime: 0 } as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations)
      .mockResolvedValueOnce([{ ID: 89, Title: "sidebar first", Updatetime: 0 }] as any)
      .mockResolvedValue([{ ID: 89, Title: "sidebar first", Updatetime: 1 }] as any);
    useAIStore.setState({
      sidebarTabs: [
        {
          ...buildSidebarTab("sidebar-89", null),
          uiState: {
            inputDraft: { content: "stale draft" },
            scrollTop: 120,
            editTarget: null,
          },
        },
      ],
      activeSidebarTabId: "sidebar-89",
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-89", "sidebar first");

    expect(UpdateConversationTitle).toHaveBeenCalledWith(89, "sidebar first");
    expect(useAIStore.getState().sidebarTabs[0].conversationId).toBe(89);
    expect(useAIStore.getState().sidebarTabs[0].title).toBe("sidebar first");
    expect(useAIStore.getState().sidebarTabs[0].uiState).toEqual({
      inputDraft: { content: "" },
      scrollTop: 0,
      editTarget: null,
    });
    expect(vi.mocked(EventsOn).mock.calls.some((c) => c[0] === "ai:event:89")).toBe(true);
  });

  it("getSidebarTabStatus applies waiting approval > error > running > done priority", () => {
    useAIStore.setState({
      sidebarTabs: [
        buildSidebarTab("approval", 10, "Approval"),
        buildSidebarTab("error", 11, "Error"),
        buildSidebarTab("running", 12, "Running"),
        buildSidebarTab("done", 13, "Done"),
      ],
      conversationMessages: {
        10: [
          { role: "assistant", content: "", blocks: [{ type: "approval", content: "", status: "pending_confirm" }] },
        ],
        11: [{ role: "assistant", content: "", blocks: [{ type: "tool", content: "", status: "error" }] }],
        12: [{ role: "assistant", content: "", blocks: [], streaming: true }],
        13: [{ role: "assistant", content: "done", blocks: [{ type: "text", content: "done", status: "completed" }] }],
      },
      conversationStreaming: {
        10: { sending: false, pendingQueue: [] },
        11: { sending: false, pendingQueue: [] },
        12: { sending: true, pendingQueue: [] },
        13: { sending: false, pendingQueue: [] },
      },
    });

    expect(useAIStore.getState().getSidebarTabStatus("approval")).toBe("waiting_approval");
    expect(useAIStore.getState().getSidebarTabStatus("error")).toBe("error");
    expect(useAIStore.getState().getSidebarTabStatus("running")).toBe("running");
    expect(useAIStore.getState().getSidebarTabStatus("done")).toBe("done");
  });

  it("stopConversation calls StopAIGeneration with the convId", async () => {
    vi.mocked(StopAIGeneration).mockResolvedValue(undefined as any);

    await useAIStore.getState().stopConversation(123);

    expect(StopAIGeneration).toHaveBeenCalledWith(123);
  });

  it("sidebar persistence strips inline <mention> XML before writing to localStorage", () => {
    const tagged = '<mention asset-id="42" type="ssh">@prod-db</mention>';
    useAIStore.setState({
      sidebarTabs: [
        {
          id: "sidebar-secure",
          conversationId: 1,
          title: "Secure",
          createdAt: 1,
          uiState: {
            inputDraft: { content: `before ${tagged} after` },
            scrollTop: 12,
            editTarget: {
              conversationId: 1,
              messageIndex: 0,
              draft: { content: `edit ${tagged} again` },
            },
          },
        },
      ],
      activeSidebarTabId: "sidebar-secure",
    });

    const persisted = JSON.parse(localStorage.getItem("ai_sidebar_tabs") || "[]");
    expect(persisted[0]?.uiState?.inputDraft?.content).toBe("before @prod-db after");
    expect(persisted[0]?.uiState?.editTarget?.draft?.content).toBe("edit @prod-db again");
    expect(persisted[0]?.uiState?.inputDraft?.content).not.toContain("<mention");
  });
});

describe("editAndResendConversation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      sidebarTabs: [],
      activeSidebarTabId: null,
    });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as any);
    vi.mocked(StopAIGeneration).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops in-flight edits without letting stale stopped events drain the old queue", async () => {
    vi.useFakeTimers();
    const callbacks: Array<(event: any) => void> = [];
    const cancels: Array<ReturnType<typeof vi.fn>> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      const cancel = vi.fn();
      cancels.push(cancel);
      return cancel;
    }) as any);

    useAIStore.setState({
      sidebarTabs: [
        {
          id: "sidebar-55",
          conversationId: 55,
          title: "t",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-55",
      conversationMessages: { 55: [] },
      conversationStreaming: { 55: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-55", "original");
    useAIStore.setState({
      conversationStreaming: {
        55: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "queued-1" },
            { id: "q2", text: "queued-2" },
          ],
        },
      },
    });
    vi.mocked(StopAIGeneration).mockImplementation(async () => {
      callbacks[0]?.({ type: "stopped" });
    });

    await useAIStore.getState().editAndResendConversation(55, 0, "edited");
    await vi.runAllTimersAsync();

    const msgs = useAIStore.getState().conversationMessages[55];
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "edited"],
      ["assistant", ""],
    ]);
    expect(useAIStore.getState().conversationStreaming[55]).toEqual({ sending: true, pendingQueue: [] });
    expect(StopAIGeneration).toHaveBeenCalledWith(55);
    expect(cancels[0]).toHaveBeenCalledTimes(1);
    expect(SendAIMessage).toHaveBeenCalledTimes(2);
    expect(
      (vi.mocked(SendAIMessage).mock.calls[1]?.[1] as Array<{ role: string; content: string }>).map((m) => [
        m.role,
        m.content,
      ])
    ).toEqual([["user", "edited"]]);
  });

  it("supports sidebar edits by conversationId with a sidebar host", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    useAIStore.setState({
      sidebarTabs: [
        {
          id: "sidebar-88",
          conversationId: 88,
          title: "t",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-88",
      conversationMessages: {
        88: [
          { role: "user", content: "sidebar old", blocks: [] },
          { role: "assistant", content: "sidebar answer", blocks: [] },
        ],
      },
      conversationStreaming: { 88: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().editAndResendConversation(88, 0, "sidebar edited");

    const msgs = useAIStore.getState().conversationMessages[88];
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "sidebar edited"],
      ["assistant", ""],
    ]);
    expect(useTabStore.getState().tabs).toEqual([]);
    expect(vi.mocked(EventsOn).mock.calls.some((call) => call[0] === "ai:event:88")).toBe(true);
    expect(vi.mocked(SendAIMessage).mock.calls[0]?.[0]).toBe(88);
  });

  it("truncates messages after the edited user turn before resending", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    useAIStore.setState({
      conversationMessages: {
        90: [
          { role: "user", content: "first", blocks: [] },
          { role: "assistant", content: "first answer", blocks: [] },
          { role: "user", content: "second", blocks: [] },
          { role: "assistant", content: "second answer", blocks: [] },
        ],
      },
      conversationStreaming: { 90: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().editAndResendConversation(90, 2, "second revised");

    const msgs = useAIStore.getState().conversationMessages[90];
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "first"],
      ["assistant", "first answer"],
      ["user", "second revised"],
      ["assistant", ""],
    ]);

    const sentMessages = vi.mocked(SendAIMessage).mock.calls[0]?.[1] as Array<{ role: string; content: string }>;
    expect(sentMessages.map((msg) => [msg.role, msg.content])).toEqual([
      ["user", "first"],
      ["assistant", "first answer"],
      ["user", "second revised"],
    ]);
  });

  it("ignores invalid indexes and non-user targets", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    useAIStore.setState({
      conversationMessages: {
        91: [
          { role: "user", content: "hello", blocks: [] },
          { role: "assistant", content: "world", blocks: [] },
        ],
      },
      conversationStreaming: { 91: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().editAndResendConversation(91, -1, "bad");
    await useAIStore.getState().editAndResendConversation(91, 1, "bad");
    await useAIStore.getState().editAndResendConversation(91, 99, "bad");
    await useAIStore.getState().editAndResendConversation(91, 0, "   ");

    expect(SendAIMessage).not.toHaveBeenCalled();
    expect(useAIStore.getState().conversationMessages[91].map((m) => [m.role, m.content])).toEqual([
      ["user", "hello"],
      ["assistant", "world"],
    ]);
  });

  it("updates local and backend titles when editing the first user turn if the current title still matches the old first prompt", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockResolvedValue([{ ID: 92, Title: "new first prompt", Updatetime: 1 }] as any);
    useTabStore.setState({
      tabs: [
        { id: "ai-92", type: "ai", label: "old title", meta: { type: "ai", conversationId: 92, title: "old title" } },
      ],
      activeTabId: "ai-92",
    });
    useAIStore.setState({
      conversations: [{ ID: 92, Title: "old title", Updatetime: 0 } as any],
      tabStates: { "ai-92": createTabState() },
      conversationMessages: {
        92: [
          { role: "user", content: "old title", blocks: [] },
          { role: "assistant", content: "answer", blocks: [] },
        ],
      },
      conversationStreaming: { 92: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().editAndResendConversation(92, 0, "new first prompt");

    expect(UpdateConversationTitle).toHaveBeenCalledWith(92, "new first prompt");
    expect(useAIStore.getState().conversations.find((conv) => conv.ID === 92)?.Title).toBe("new first prompt");
    expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-92")?.label).toBe("new first prompt");
    expect((useTabStore.getState().tabs.find((tab) => tab.id === "ai-92")?.meta as AITabMeta | undefined)?.title).toBe(
      "new first prompt"
    );
  });

  it("keeps a user-customized title when editing the first user turn", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    useTabStore.setState({
      tabs: [
        {
          id: "ai-94",
          type: "ai",
          label: "custom title",
          meta: { type: "ai", conversationId: 94, title: "custom title" },
        },
      ],
      activeTabId: "ai-94",
    });
    useAIStore.setState({
      conversations: [{ ID: 94, Title: "custom title", Updatetime: 0 } as any],
      tabStates: { "ai-94": createTabState() },
      conversationMessages: {
        94: [
          { role: "user", content: "old title", blocks: [] },
          { role: "assistant", content: "answer", blocks: [] },
        ],
      },
      conversationStreaming: { 94: { sending: false, pendingQueue: [] } },
      sidebarTabs: [
        {
          id: "sidebar-94",
          conversationId: 94,
          title: "custom title",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-94",
    });

    await useAIStore.getState().editAndResendConversation(94, 0, "new first prompt");

    expect(UpdateConversationTitle).not.toHaveBeenCalled();
    expect(useAIStore.getState().conversations.find((conv) => conv.ID === 94)?.Title).toBe("custom title");
    expect(useAIStore.getState().sidebarTabs.find((tab) => tab.id === "sidebar-94")?.title).toBe("custom title");
    expect(useTabStore.getState().tabs.find((tab) => tab.id === "ai-94")?.label).toBe("custom title");
    expect(
      (vi.mocked(SendAIMessage).mock.calls[0]?.[1] as Array<{ role: string; content: string }>).map((m) => [
        m.role,
        m.content,
      ])
    ).toEqual([["user", "new first prompt"]]);
  });

  it("editAndResendConversation does not wait for list refresh before replaying the first turn", async () => {
    vi.mocked(EventsOn).mockReturnValue(() => {});
    let resolveRefresh: ((value: any) => void) | undefined;
    vi.mocked(ListConversations).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }) as any
    );
    useTabStore.setState({
      tabs: [
        { id: "ai-93", type: "ai", label: "old title", meta: { type: "ai", conversationId: 93, title: "old title" } },
      ],
      activeTabId: "ai-93",
    });
    useAIStore.setState({
      conversations: [{ ID: 93, Title: "old title", Updatetime: 0 } as any],
      tabStates: { "ai-93": createTabState() },
      conversationMessages: {
        93: [
          { role: "user", content: "old title", blocks: [] },
          { role: "assistant", content: "answer", blocks: [] },
        ],
      },
      conversationStreaming: { 93: { sending: false, pendingQueue: [] } },
    });

    const replayPromise = useAIStore.getState().editAndResendConversation(93, 0, "new first prompt");

    await waitForStoreCondition(() => vi.mocked(SendAIMessage).mock.calls.length === 1);
    expect(UpdateConversationTitle).toHaveBeenCalledWith(93, "new first prompt");

    resolveRefresh?.([{ ID: 93, Title: "new first prompt", Updatetime: 1 }] as any);
    await replayPromise;
  });
});

describe("AI conversation persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
    });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as any);
    vi.mocked(EventsOn).mockReturnValue(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("persists user message immediately without scheduling an assistant placeholder snapshot", async () => {
    const tabId = "ai-100";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 100, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({ tabStates: { [tabId]: createTabState() } });

    // 用户消息立即落盘一次，紧接着的 assistant placeholder 只更新内存，
    // 等后续关键事件或终态再落盘。
    await useAIStore.getState().sendToTab(tabId, "hi");
    expect(SaveConversationMessages).toHaveBeenCalledTimes(1);
    expect(vi.mocked(SaveConversationMessages).mock.calls[0][0]).toBe(100);

    await vi.advanceTimersByTimeAsync(300);
    expect(SaveConversationMessages).toHaveBeenCalledTimes(1);
  });

  it("normalizes running/pending_confirm blocks when persisting a streaming snapshot", async () => {
    const tabId = "ai-101";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 101, title: "t" } }],
      activeTabId: tabId,
    });
    // Pre-seed an in-progress assistant message with blocks in transient states.
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: {
        101: [
          {
            role: "assistant",
            content: "partial",
            streaming: true,
            blocks: [
              { type: "tool", content: "", status: "running", toolName: "ssh" },
              { type: "approval", content: "", status: "pending_confirm" },
              { type: "text", content: "ok", status: "completed" },
            ],
          },
        ],
      },
      conversationStreaming: { 101: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "next");

    expect(SaveConversationMessages).toHaveBeenCalled();
    const [, , displayMsgs] = vi.mocked(SaveConversationMessages).mock.calls[0];
    const assistant = (displayMsgs as any[]).find((m) => m.role === "assistant" && m.content === "partial");
    expect(assistant).toBeTruthy();
    expect(assistant.blocks.map((b: any) => b.status)).toEqual(["cancelled", "cancelled", "completed"]);
  });

  it("flushes a final snapshot when closing the AI tab", async () => {
    const tabId = "ai-102";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 102, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({ tabStates: { [tabId]: createTabState() } });

    await useAIStore.getState().sendToTab(tabId, "hi");
    expect(SaveConversationMessages).toHaveBeenCalledTimes(1);

    // 关闭标签同步 flush 一次最终快照。
    useTabStore.getState().closeTab(tabId);
    expect(SaveConversationMessages).toHaveBeenCalledTimes(2);

    // 没有会话消息定时落盘，300ms 后不应再产生额外保存。
    await vi.advanceTimersByTimeAsync(300);
    expect(SaveConversationMessages).toHaveBeenCalledTimes(2);
  });

  it("preserves in-flight streaming assistant message when closing tab mid-stream", () => {
    const tabId = "ai-103";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 103, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: {
        103: [
          { role: "user", content: "go", blocks: [] },
          {
            role: "assistant",
            content: "partial",
            streaming: true,
            blocks: [
              { type: "tool", content: "", status: "running", toolName: "ssh" },
              { type: "text", content: "ok", status: "completed" },
            ],
          },
        ],
      },
      conversationStreaming: { 103: { sending: true, pendingQueue: [] } },
    });

    useTabStore.getState().closeTab(tabId);

    expect(SaveConversationMessages).toHaveBeenCalledTimes(1);
    const [convIdArg, , displayMsgs] = vi.mocked(SaveConversationMessages).mock.calls[0];
    expect(convIdArg).toBe(103);
    const assistant = (displayMsgs as any[]).find((m) => m.role === "assistant");
    expect(assistant).toBeTruthy();
    expect(assistant.content).toBe("partial");
    expect(assistant.blocks.map((b: any) => b.status)).toEqual(["cancelled", "completed"]);
  });
});

describe("sidebar and main tab multi-host behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [{ ID: 50, Title: "t", Updatetime: 0 } as any],
      conversationMessages: { 50: [] },
      conversationStreaming: { 50: { sending: false, pendingQueue: [] } },
      sidebarTabs: [
        {
          id: "sidebar-50",
          conversationId: 50,
          title: "t",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-50",
    });
    vi.mocked(LoadConversationMessages).mockResolvedValue([] as any);
  });

  it("openConversationTab keeps the sidebar host for the same conversation", async () => {
    await useAIStore.getState().openConversationTab(50);
    expect(useAIStore.getState().sidebarTabs).toHaveLength(1);
    expect(useAIStore.getState().sidebarTabs[0].conversationId).toBe(50);
  });

  it("promoteSidebarToTab opens a main tab without clearing the sidebar host", async () => {
    const tabId = await useAIStore.getState().promoteSidebarToTab("sidebar-50");
    expect(tabId).toBeTruthy();
    expect(useAIStore.getState().sidebarTabs[0].conversationId).toBe(50);
    expect(useTabStore.getState().tabs.find((tab) => tab.id === tabId)?.type).toBe("ai");
  });

  it("deleteConversation removes every sidebar host for that conversation", async () => {
    vi.mocked(DeleteConversation).mockResolvedValue(undefined as any);
    await useAIStore.getState().deleteConversation(50);
    expect(useAIStore.getState().sidebarTabs).toEqual([]);
  });

  it("deleteConversation falls back to the right sidebar neighbor when the active host is removed", async () => {
    vi.mocked(DeleteConversation).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockResolvedValue([
      { ID: 51, Title: "left", Updatetime: 0 },
      { ID: 53, Title: "right", Updatetime: 0 },
    ] as any);
    useAIStore.setState({
      conversations: [
        { ID: 51, Title: "left", Updatetime: 0 } as any,
        { ID: 52, Title: "middle", Updatetime: 0 } as any,
        { ID: 53, Title: "right", Updatetime: 0 } as any,
      ],
      sidebarTabs: [
        {
          id: "sidebar-left",
          conversationId: 51,
          title: "left",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
        {
          id: "sidebar-middle",
          conversationId: 52,
          title: "middle",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
        {
          id: "sidebar-right",
          conversationId: 53,
          title: "right",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-middle",
    });

    await useAIStore.getState().deleteConversation(52);

    expect(useAIStore.getState().sidebarTabs.map((tab) => tab.id)).toEqual(["sidebar-left", "sidebar-right"]);
    expect(useAIStore.getState().activeSidebarTabId).toBe("sidebar-right");
  });

  it("background-opened sidebar tabs do not steal the active sidebar tab", () => {
    useAIStore.getState().openSidebarConversationInSidebar(50, { activate: false, reuseIfOpen: true });
    const newTabId = useAIStore.getState().openSidebarConversationInSidebar(77, { activate: false, reuseIfOpen: true });
    expect(useAIStore.getState().activeSidebarTabId).toBe("sidebar-50");
    expect(useAIStore.getState().sidebarTabs.some((tab) => tab.id === newTabId)).toBe(true);
  });

  it("closing the last sidebar host stops the live conversation and keeps queued messages until stop completes", async () => {
    const callbacks: Array<(event: any) => void> = [];
    const cancels: Array<ReturnType<typeof vi.fn>> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      const cancel = vi.fn();
      cancels.push(cancel);
      return cancel;
    }) as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(StopAIGeneration).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockResolvedValue([{ ID: 60, Title: "first", Updatetime: 1 }] as any);

    useAIStore.setState({
      sidebarTabs: [
        {
          id: "sidebar-live",
          conversationId: 60,
          title: "Live",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-live",
      conversationMessages: { 60: [] },
      conversationStreaming: { 60: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-live", "first");
    useAIStore.setState({
      conversationStreaming: {
        60: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "queued-1" },
            { id: "q2", text: "queued-2" },
          ],
        },
      },
    });

    useAIStore.getState().closeSidebarTab("sidebar-live");

    expect(StopAIGeneration).toHaveBeenCalledWith(60);
    expect(cancels[0]).not.toHaveBeenCalled();
    expect(useAIStore.getState().sidebarTabs).toEqual([]);

    callbacks[0]?.({ type: "stopped" });
    await waitForStoreCondition(() => cancels[0]?.mock.calls.length === 1);

    expect(useAIStore.getState().conversationStreaming[60]).toMatchObject({
      sending: false,
      pendingQueue: [
        { id: "q1", text: "queued-1" },
        { id: "q2", text: "queued-2" },
      ],
    });
    expect(vi.mocked(SendAIMessage)).toHaveBeenCalledTimes(1);
  });
});

describe("DeepSeek-v4 多轮 tool 调用历史展开", () => {
  const buildHistory = () => [
    { role: "user" as const, content: "查 SSH 服务器", blocks: [], streaming: false },
    {
      role: "assistant" as const,
      content: "找到 2 台",
      streaming: false,
      blocks: [
        { type: "thinking" as const, content: "我先查一下" },
        {
          type: "tool" as const,
          content: '[{"id":1}]',
          toolName: "list_assets",
          toolInput: '{"asset_type":"ssh"}',
          toolCallId: "call_001",
          status: "completed" as const,
        },
        { type: "thinking" as const, content: "再过滤一下" },
        { type: "text" as const, content: "找到 2 台" },
      ],
    },
    { role: "user" as const, content: "再看 redis", blocks: [], streaming: false },
  ];

  const buildSidebarTabFor = (convId: number) => ({
    id: `sidebar-${convId}`,
    conversationId: convId,
    title: "新对话",
    createdAt: 1,
    uiState: {
      inputDraft: { content: "" },
      scrollTop: 0,
      editTarget: null,
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    vi.mocked(EventsOn).mockReturnValue(() => {});
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
  });

  it("DeepSeek-v4 模型：assistant blocks 展开为 assistant(tool_calls)+tool+assistant(text) 多条标准消息", async () => {
    useAIStore.setState({
      modelName: "deepseek-v4-pro",
      sidebarTabs: [buildSidebarTabFor(100)],
      activeSidebarTabId: "sidebar-100",
      conversationMessages: { 100: buildHistory() },
      conversationStreaming: { 100: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-100", "再看 redis");

    const args = vi.mocked(SendAIMessage).mock.calls.at(-1)!;
    const apiMsgs = args[1] as any[];

    // user / assistant(thinking+tool_calls) / tool / assistant(final text) / user / user
    // 注意 sendFromSidebarTab 会再追加一条 user 消息
    const roles = apiMsgs.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "tool", "assistant", "user", "user"]);

    const toolCallAssistant = apiMsgs[1];
    expect(toolCallAssistant.thinking).toBe("我先查一下");
    expect(toolCallAssistant.reasoning_content).toBe("我先查一下");
    expect(toolCallAssistant.tool_calls).toHaveLength(1);
    expect(toolCallAssistant.tool_calls[0].id).toBe("call_001");
    expect(toolCallAssistant.tool_calls[0].function.name).toBe("list_assets");

    const toolMsg = apiMsgs[2];
    expect(toolMsg.tool_call_id).toBe("call_001");
    expect(toolMsg.content).toBe('[{"id":1}]');

    const finalAssistant = apiMsgs[3];
    expect(finalAssistant.thinking).toBe("再过滤一下");
    expect(finalAssistant.reasoning_content).toBe("再过滤一下");
    expect(finalAssistant.content).toBe("找到 2 台");
    expect(finalAssistant.tool_calls).toBeUndefined();
  });

  it("非 DeepSeek-v4 模型：也展开 tool_calls + 工具结果（#230），但不回放 reasoning_content", async () => {
    // 回归 #230：塌缩历史会丢掉工具结构，长对话里模型跨 turn 看不到自己调过工具、开始编造。
    // 修复后所有 provider 都展开 tool_calls/结果；reasoning_content 仍仅 deepseek-v4 回放。
    useAIStore.setState({
      modelName: "gpt-4o",
      sidebarTabs: [buildSidebarTabFor(101)],
      activeSidebarTabId: "sidebar-101",
      conversationMessages: { 101: buildHistory() },
      conversationStreaming: { 101: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-101", "再看 redis");

    const args = vi.mocked(SendAIMessage).mock.calls.at(-1)!;
    const apiMsgs = args[1] as any[];

    // user / assistant(tool_calls) / tool / assistant(final text) / user / user
    expect(apiMsgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user", "user"]);

    const toolCallAssistant = apiMsgs[1];
    expect(toolCallAssistant.tool_calls).toHaveLength(1);
    expect(toolCallAssistant.tool_calls[0].id).toBe("call_001");
    expect(toolCallAssistant.tool_calls[0].function.name).toBe("list_assets");
    // 非 deepseek-v4：不带 reasoning_content / thinking
    expect(toolCallAssistant.reasoning_content).toBeUndefined();
    expect(toolCallAssistant.thinking).toBeUndefined();

    expect(apiMsgs[2].tool_call_id).toBe("call_001");
    expect(apiMsgs[2].content).toBe('[{"id":1}]');

    const finalAssistant = apiMsgs[3];
    expect(finalAssistant.content).toBe("找到 2 台");
    expect(finalAssistant.tool_calls).toBeUndefined();
    expect(finalAssistant.reasoning_content).toBeUndefined();
  });

  it("存盘/重载会话保留 tool block 的 toolCallId（#230：重载后仍能展开工具历史）", async () => {
    // 存盘侧：toDisplayMessages 必须写出 toolCallId
    useAIStore.setState({
      modelName: "gpt-4o",
      sidebarTabs: [buildSidebarTabFor(103)],
      activeSidebarTabId: "sidebar-103",
      conversationMessages: { 103: buildHistory() },
      conversationStreaming: { 103: { sending: false, pendingQueue: [] } },
    });
    await useAIStore.getState().sendFromSidebarTab("sidebar-103", "再看 redis");

    const savedBlocks = vi
      .mocked(SaveConversationMessages)
      .mock.calls.flatMap((c) => (c[2] as any[]).flatMap((m) => m.blocks || []));
    const savedTool = savedBlocks.find((b) => b.type === "tool");
    expect(savedTool).toBeDefined();
    expect(savedTool.toolCallId).toBe("call_001");

    // 重载侧：convertDisplayMessages 必须还原 toolCallId
    vi.mocked(LoadConversationMessages).mockResolvedValue([
      { role: "user", content: "查 SSH", blocks: [] },
      {
        role: "assistant",
        content: "找到 2 台",
        blocks: [
          {
            type: "tool",
            content: '[{"id":1}]',
            toolName: "list_assets",
            toolInput: "{}",
            toolCallId: "call_777",
            status: "completed",
          },
          { type: "text", content: "找到 2 台" },
        ],
      },
    ] as any);
    useAIStore.setState({ conversations: [{ ID: 104, Title: "t" } as any] });

    await useAIStore.getState().openConversationTab(104);

    const loaded = useAIStore.getState().conversationMessages[104];
    const loadedTool = loaded.flatMap((m) => m.blocks).find((b) => b.type === "tool");
    expect(loadedTool?.toolCallId).toBe("call_777");
  });

  it("DeepSeek-v4 模型 + 老数据（tool block 缺 toolCallId）：兜底为塌缩消息，不抛错", async () => {
    const legacyHistory = [
      { role: "user" as const, content: "old turn", blocks: [], streaming: false },
      {
        role: "assistant" as const,
        content: "done",
        streaming: false,
        blocks: [
          { type: "thinking" as const, content: "thoughts" },
          // 缺 toolCallId 的旧持久化数据
          {
            type: "tool" as const,
            content: "result",
            toolName: "list_assets",
            toolInput: "{}",
            status: "completed" as const,
          },
          { type: "text" as const, content: "done" },
        ],
      },
      { role: "user" as const, content: "next", blocks: [], streaming: false },
    ];

    useAIStore.setState({
      modelName: "deepseek-v4-pro",
      sidebarTabs: [buildSidebarTabFor(102)],
      activeSidebarTabId: "sidebar-102",
      conversationMessages: { 102: legacyHistory },
      conversationStreaming: { 102: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-102", "next");

    const args = vi.mocked(SendAIMessage).mock.calls.at(-1)!;
    const apiMsgs = args[1] as any[];

    // 老数据回退到塌缩：user / assistant(单条，含 reasoning_content) / user / user
    expect(apiMsgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "user"]);
    expect(apiMsgs[1].content).toBe("done");
    expect(apiMsgs[1].reasoning_content).toBe("thoughts");
    expect(apiMsgs[1].tool_calls).toBeUndefined();
  });
});

describe("stream buffer batching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
    });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function startStreamingConversation(convId: number) {
    const callbacks: Array<(event: any) => void> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);

    const tabId = `ai-${convId}`;
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: convId, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { [convId]: [] },
      conversationStreaming: { [convId]: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "hi");
    return callbacks;
  }

  it("content 事件在 50ms 窗口内合并成一次消息更新", async () => {
    const callbacks = await startStreamingConversation(201);
    let messageUpdates = 0;
    const unsubscribe = useAIStore.subscribe((state, previous) => {
      if (state.conversationMessages[201] !== previous.conversationMessages[201]) {
        messageUpdates += 1;
      }
    });

    callbacks[0]?.({ type: "content", content: "Hel" });
    callbacks[0]?.({ type: "content", content: "lo " });
    callbacks[0]?.({ type: "content", content: "world" });

    expect(useAIStore.getState().conversationMessages[201].at(-1)?.content).toBe("");
    expect(messageUpdates).toBe(0);

    await vi.advanceTimersByTimeAsync(49);
    expect(useAIStore.getState().conversationMessages[201].at(-1)?.content).toBe("");
    expect(messageUpdates).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    unsubscribe();

    const assistant = useAIStore.getState().conversationMessages[201].at(-1)!;
    expect(assistant.content).toBe("Hello world");
    expect(assistant.blocks).toEqual([{ type: "text", content: "Hello world" }]);
    expect(messageUpdates).toBe(1);
  });

  it("thinking 事件同样按窗口合并到 running thinking block", async () => {
    const callbacks = await startStreamingConversation(202);

    callbacks[0]?.({ type: "thinking", content: "step 1" });
    callbacks[0]?.({ type: "thinking", content: "\nstep 2" });

    expect(useAIStore.getState().conversationMessages[202].at(-1)?.blocks).toEqual([]);

    await vi.advanceTimersByTimeAsync(50);

    const assistant = useAIStore.getState().conversationMessages[202].at(-1)!;
    expect(assistant.content).toBe("");
    expect(assistant.blocks).toEqual([{ type: "thinking", content: "step 1\nstep 2", status: "running" }]);
  });

  it("非流式事件会先 flush 缓冲并取消未触发 timer", async () => {
    const callbacks = await startStreamingConversation(203);

    callbacks[0]?.({ type: "content", content: "final text" });
    callbacks[0]?.({ type: "done" });

    let assistant = useAIStore.getState().conversationMessages[203].at(-1)!;
    expect(assistant.content).toBe("final text");
    expect(assistant.streaming).toBe(false);

    await vi.advanceTimersByTimeAsync(100);

    assistant = useAIStore.getState().conversationMessages[203].at(-1)!;
    expect(assistant.content).toBe("final text");
    expect(assistant.blocks).toEqual([{ type: "text", content: "final text" }]);
  });
});

describe("queue_consumed handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
  });

  // 模拟 cago 一次 drainSteer 批量消费 N 条 Steer：连续 N 个 queue_consumed
  // 事件在 LLM 出任何 token 前发上来。修复前每个事件都会插一个新的 streaming
  // assistant 气泡——结果留下 N-1 个永远填不上的空气泡。
  it("连续多条 queue_consumed 不留空 assistant 气泡", async () => {
    const callbacks: Array<(event: any) => void> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);

    const tabId = "ai-100";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 100, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { 100: [] },
      conversationStreaming: { 100: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "你好啊");
    // sendToTab 已经把第一条 user + 空 streaming assistant 写进了 messages
    // 现在伪造后端一次性 drain 3 条 Steer 的事件序列
    callbacks[0]?.({ type: "queue_consumed", content: "哈哈哈" });
    callbacks[0]?.({ type: "queue_consumed", content: "哈哈哈" });
    callbacks[0]?.({ type: "queue_consumed", content: "提供给" });

    const msgs = useAIStore.getState().conversationMessages[100];
    // 期望：user 你好啊 / user 哈哈哈 / user 哈哈哈 / user 提供给 / 一个 streaming assistant
    // —— 而不是 user / 空 / user / 空 / user / 空 / user / streaming
    const roles = msgs.map((m) => m.role);
    expect(roles).toEqual(["user", "user", "user", "user", "assistant"]);
    expect(msgs.slice(0, 4).map((m) => m.content)).toEqual(["你好啊", "哈哈哈", "哈哈哈", "提供给"]);
    expect(msgs[4].streaming).toBe(true);
    expect(msgs[4].content).toBe("");
    expect(msgs[4].blocks).toEqual([]);
  });

  it("queue_consumed 带 queue_id 时按 id 移除本地 pendingQueue", async () => {
    const callbacks: Array<(event: any) => void> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);

    const tabId = "ai-102";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 102, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { 102: [] },
      conversationStreaming: { 102: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "hi");
    useAIStore.setState({
      conversationStreaming: {
        102: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "first" },
            { id: "q2", text: "second" },
          ],
        },
      },
    });

    callbacks[0]?.({ type: "queue_consumed", queue_id: "q2", content: "second" });

    expect(useAIStore.getState().conversationStreaming[102].pendingQueue).toEqual([{ id: "q1", text: "first" }]);
    const msgs = useAIStore.getState().conversationMessages[102];
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "hi"],
      ["user", "second"],
      ["assistant", ""],
    ]);
  });

  // 反向：LLM 已经写过内容的 assistant 必须保留（设 streaming:false），
  // 不能被新 queue_consumed 当空壳丢掉。
  it("有内容的 assistant 会被收尾保留，不被误删", async () => {
    const callbacks: Array<(event: any) => void> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);

    const tabId = "ai-101";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 101, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { 101: [] },
      conversationStreaming: { 101: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "hi");
    // 模拟第一轮 LLM 已经出了文本
    callbacks[0]?.({ type: "content", content: "Hello world" });
    callbacks[0]?.({ type: "queue_consumed", content: "扩展信息" });

    const msgs = useAIStore.getState().conversationMessages[101];
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    // 前一条 assistant 收尾，文本保留
    expect(msgs[1].streaming).toBe(false);
    // 新一轮 assistant 空 streaming
    expect(msgs[3].streaming).toBe(true);
    expect(msgs[3].blocks).toEqual([]);
  });
});

describe("ChatMessage.id 稳定性", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
  });

  // 回归 Copilot review：index 作 key 时，edit&resend / queue_consumed 截断重插会让
  // React 复用错误 fiber，ToolBlock/ThinkingBlock 的 expanded 等本地 state 串到别的消息。
  // 修复方式是给 ChatMessage 分配稳定 id，且新插消息 id 必须与旧消息不同。
  it("send + queue_consumed 写入的消息都有唯一 id", async () => {
    const callbacks: Array<(event: any) => void> = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);

    const tabId = "ai-200";
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: 200, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { 200: [] },
      conversationStreaming: { 200: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendToTab(tabId, "hi");
    callbacks[0]?.({ type: "content", content: "answer" });
    callbacks[0]?.({ type: "queue_consumed", content: "next" });

    const msgs = useAIStore.getState().conversationMessages[200];
    const ids = msgs.map((m) => m.id);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("convertDisplayMessages 给从后端加载的每条消息分配 id", async () => {
    vi.mocked(LoadConversationMessages).mockResolvedValue([
      { role: "user", content: "a", blocks: [] },
      { role: "assistant", content: "b", blocks: [] },
    ] as any);
    useAIStore.setState({
      conversationMessages: {},
      conversationStreaming: {},
    });

    await useAIStore.getState().openConversationTab(300);
    await waitForStoreCondition(() => (useAIStore.getState().conversationMessages[300] || []).length === 2);

    const msgs = useAIStore.getState().conversationMessages[300];
    expect(msgs[0].id).toBeTruthy();
    expect(msgs[1].id).toBeTruthy();
    expect(msgs[0].id).not.toBe(msgs[1].id);
  });
});

// AI 错误处理 & 自动重试：验证 cago EventRetry / EventError 翻译到前端后的状态机行为，
// 以及 retryStatus → ErrorBlock 物化在退出路径的落盘。
describe("retry/error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
    });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as any);
  });

  async function startStreamingConv(convId: number) {
    const callbacks: Array<(event: any) => void> = [];
    vi.mocked(EventsOn).mockImplementation(((_n: string, h: (event: any) => void) => {
      callbacks.push(h);
      return () => {};
    }) as any);
    const tabId = `ai-${convId}`;
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: convId, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { [convId]: [] },
      conversationStreaming: { [convId]: { sending: false, pendingQueue: [] } },
    });
    await useAIStore.getState().sendToTab(tabId, "hi");
    return callbacks;
  }

  it("retry 事件把 attempt/delayMs/cause 写入 lastAssistant.retryStatus", async () => {
    const cbs = await startStreamingConv(401);
    cbs[0]?.({ type: "retry", content: "2", retryDelayMs: 3000, error: "timeout" });
    const last = useAIStore.getState().conversationMessages[401].at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.retryStatus).toBeTruthy();
    expect(last.retryStatus!.attempt).toBe(2);
    expect(last.retryStatus!.delayMs).toBe(3000);
    expect(last.retryStatus!.cause).toBe("timeout");
  });

  it("retry 之后到达 tool_start 等非 retry 事件会清掉 retryStatus", async () => {
    const cbs = await startStreamingConv(402);
    cbs[0]?.({ type: "retry", content: "1", retryDelayMs: 2000, error: "timeout" });
    expect(useAIStore.getState().conversationMessages[402].at(-1)?.retryStatus).toBeTruthy();
    cbs[0]?.({ type: "tool_start", tool_name: "local_bash", tool_input: "{}", tool_call_id: "t1" });
    expect(useAIStore.getState().conversationMessages[402].at(-1)?.retryStatus).toBeUndefined();
  });

  it("tool_result 的结构化 is_error 将工具块标记为 error", async () => {
    const cbs = await startStreamingConv(407);
    cbs[0]?.({ type: "tool_start", tool_name: "cp", tool_input: "{}", tool_call_id: "cp-deny" });
    cbs[0]?.({
      type: "tool_result",
      tool_name: "cp",
      tool_call_id: "cp-deny",
      content: "USER DENIED: transfer rejected",
      is_error: true,
    });

    const toolBlock = useAIStore
      .getState()
      .conversationMessages[407].at(-1)
      ?.blocks.find((block) => block.type === "tool");
    expect(toolBlock?.status).toBe("error");
  });

  it("error 事件 push 一个 ErrorBlock 并 classify 分类", async () => {
    const cbs = await startStreamingConv(403);
    cbs[0]?.({ type: "error", error: "401 unauthorized: invalid api key" });
    const last = useAIStore.getState().conversationMessages[403].at(-1)!;
    const err = last.blocks.find((b) => b.type === "error");
    expect(err).toBeTruthy();
    expect(err?.errorKind).toBe("auth");
    expect(err?.errorDetail).toContain("401");
    expect(last.streaming).toBe(false);
    expect(useAIStore.getState().conversationStreaming[403]?.sending).toBe(false);
  });

  it("error 分类块在 save/load round-trip 中保留 errorKind 和 errorDetail", async () => {
    const cbs = await startStreamingConv(406);
    cbs[0]?.({ type: "error", error: "401 unauthorized: invalid api key" });
    // error 事件立即落盘（只发变化的尾部）；关 tab 时快照与上次落盘一致，不再发起保存。
    const saved = vi.mocked(SaveConversationMessages).mock.calls.at(-1)![2] as any[];

    vi.mocked(SaveConversationMessages).mockClear();
    useTabStore.getState().closeTab("ai-406");
    await new Promise((r) => setTimeout(r, 0));
    expect(SaveConversationMessages).not.toHaveBeenCalled();

    const savedErr = saved.at(-1)?.blocks.find((b: any) => b.type === "error");
    expect(savedErr?.errorKind).toBe("auth");
    expect(savedErr?.errorDetail).toContain("401");

    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      conversationMessages: {},
      conversationStreaming: {},
      conversations: [{ ID: 406, Title: "t", Updatetime: 0 } as any],
    });
    vi.mocked(LoadConversationMessages).mockResolvedValueOnce(saved as any);

    await useAIStore.getState().openConversationTab(406);

    const loadedErr = useAIStore
      .getState()
      .conversationMessages[406].at(-1)
      ?.blocks.find((b) => b.type === "error");
    expect(loadedErr?.errorKind).toBe("auth");
    expect(loadedErr?.errorDetail).toContain("401");
  });

  it("stopped 事件清 retryStatus 但不 push ErrorBlock", async () => {
    const cbs = await startStreamingConv(404);
    cbs[0]?.({ type: "retry", content: "1", retryDelayMs: 1000, error: "timeout" });
    cbs[0]?.({ type: "stopped" });
    const last = useAIStore.getState().conversationMessages[404].at(-1)!;
    expect(last.retryStatus).toBeUndefined();
    expect(last.blocks.some((b) => b.type === "error")).toBe(false);
  });

  it("includeStreaming 落盘时把 retryStatus 物化成 kind=interrupted 的 ErrorBlock 并在 round-trip 中保留", async () => {
    const cbs = await startStreamingConv(405);
    cbs[0]?.({ type: "retry", content: "2", retryDelayMs: 5000, error: "connection reset" });
    // 模拟应用退出 / 关 tab：触发 flushAllConversationsAsync 调 SaveConversationMessages(toDisplayMessages(.., true))
    vi.mocked(SaveConversationMessages).mockClear();
    // 直接通过 conversationMessages 验证 toDisplayMessages 路径：调用一次关闭 tab 触发 persist
    useTabStore.getState().closeTab("ai-405");
    await waitForStoreCondition(() => vi.mocked(SaveConversationMessages).mock.calls.length > 0);
    const calls = vi.mocked(SaveConversationMessages).mock.calls;
    const lastSaved = calls.at(-1)![2] as any[];
    const lastMsg = lastSaved.at(-1);
    const errBlock = lastMsg.blocks.find((b: any) => b.type === "error");
    expect(errBlock).toBeTruthy();
    expect(errBlock.errorKind).toBe("interrupted");
    expect(errBlock.errorDetail).toBe("connection reset");
    // 序列化结果中不应该有 retryStatus（ConversationDisplayMessage 没有该字段）。
    expect((lastMsg as any).retryStatus).toBeUndefined();

    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      conversationMessages: {},
      conversationStreaming: {},
      conversations: [{ ID: 405, Title: "t", Updatetime: 0 } as any],
    });
    vi.mocked(LoadConversationMessages).mockResolvedValueOnce(lastSaved as any);

    await useAIStore.getState().openConversationTab(405);

    const loadedErr = useAIStore
      .getState()
      .conversationMessages[405].at(-1)
      ?.blocks.find((b) => b.type === "error");
    expect(loadedErr?.errorKind).toBe("interrupted");
    expect(loadedErr?.errorDetail).toBe("connection reset");
  });
});

describe("AI 会话块递归安全持久化（嵌套 agent child blocks）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
    });
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as any);
    vi.mocked(EventsOn).mockReturnValue(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("存盘时嵌套 agent child blocks 随持久化 DTO 递归携带（原始值逐字写入）", async () => {
    useAIStore.setState({
      sidebarTabs: [
        {
          id: "sidebar-redact-1",
          conversationId: 200,
          title: "t",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-redact-1",
      conversationMessages: {
        200: [
          {
            role: "assistant",
            content: "",
            blocks: [
              {
                type: "agent",
                content: "",
                agentRole: "helper",
                agentTask: "deploy",
                status: "completed",
                childBlocks: [
                  {
                    type: "tool",
                    content: "",
                    toolName: "put_asset",
                    toolInput: '{"password":"frontend-credential-sentinel"}',
                    toolCallId: "call_n1",
                    status: "completed",
                  },
                ],
              },
            ],
          },
        ],
      },
      conversationStreaming: { 200: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-redact-1", "继续");

    const savedMsgs = vi.mocked(SaveConversationMessages).mock.calls.flatMap((c) => c[2] as any[]);
    const agentBlock = savedMsgs.flatMap((m) => m.blocks || []).find((b) => b.type === "agent");
    expect(agentBlock).toBeDefined();
    expect(agentBlock.childBlocks).toHaveLength(1);
    expect(agentBlock.childBlocks[0].type).toBe("tool");
    expect(agentBlock.childBlocks[0].toolInput).toBe('{"password":"frontend-credential-sentinel"}');
  });

  it("重载会话恢复嵌套 agent child blocks（原始值逐字读回；旧字面 <redacted> 也原样保留）", async () => {
    vi.mocked(LoadConversationMessages).mockResolvedValue([
      { role: "user", content: "hi", blocks: [] },
      {
        role: "assistant",
        content: "",
        blocks: [
          {
            type: "agent",
            content: "",
            status: "completed",
            childBlocks: [
              {
                type: "tool",
                content: "ok",
                toolName: "put_asset",
                toolInput: '{"password":"frontend-credential-sentinel"}',
                toolCallId: "call_n2",
                status: "completed",
              },
            ],
          },
        ],
      },
    ] as any);
    useAIStore.setState({ conversations: [{ ID: 201, Title: "t" } as any] });

    await useAIStore.getState().openConversationTab(201);

    const loaded = useAIStore.getState().conversationMessages[201];
    const agentBlock = loaded.flatMap((m) => m.blocks).find((b) => b.type === "agent");
    expect(agentBlock).toBeDefined();
    expect(agentBlock!.childBlocks).toHaveLength(1);
    expect(agentBlock!.childBlocks![0].toolInput).toBe('{"password":"frontend-credential-sentinel"}');

    // 已持久化的字面 <redacted> 作为普通不可恢复字面值原样返回，不猜测不重写。
    vi.mocked(LoadConversationMessages).mockResolvedValue([
      {
        role: "assistant",
        content: "",
        blocks: [
          {
            type: "tool",
            content: "ok: --api-key <redacted>",
            toolName: "put_asset",
            toolInput: '{"password":"<redacted>"}',
            toolCallId: "call_lit",
            status: "completed",
          },
        ],
      },
    ] as any);
    useAIStore.setState({ conversations: [{ ID: 203, Title: "t2" } as any] });
    await useAIStore.getState().openConversationTab(203);
    const literal = useAIStore.getState().conversationMessages[203];
    const toolBlock = literal.flatMap((m) => m.blocks).find((b) => b.type === "tool");
    expect(toolBlock!.toolInput).toBe('{"password":"<redacted>"}');
    expect(toolBlock!.content).toBe("ok: --api-key <redacted>");
  });

  it("下一轮模型历史携带原始 tool input/result（逐字一致）", async () => {
    useAIStore.setState({
      modelName: "gpt-4o",
      sidebarTabs: [
        {
          id: "sidebar-redact-3",
          conversationId: 202,
          title: "t",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "sidebar-redact-3",
      conversationMessages: {
        202: [
          {
            role: "assistant",
            content: "done",
            blocks: [
              {
                type: "tool",
                content: `{"rows":1,"token":"next-round-credential-sentinel"}`,
                toolName: "query",
                toolInput: '{"password":"next-round-credential-sentinel"}',
                toolCallId: "call_n3",
                status: "completed",
              },
              { type: "text", content: "done" },
            ],
          },
        ],
      },
      conversationStreaming: { 202: { sending: false, pendingQueue: [] } },
    });

    await useAIStore.getState().sendFromSidebarTab("sidebar-redact-3", "再看");

    const args = vi.mocked(SendAIMessage).mock.calls.at(-1)!;
    const apiMsgs = args[1] as any[];
    const toolAssistant = apiMsgs.find((m) => m.role === "assistant" && m.tool_calls);
    expect(toolAssistant.tool_calls[0].function.arguments).toBe('{"password":"next-round-credential-sentinel"}');
    const toolMsg = apiMsgs.find((m) => m.role === "tool");
    expect(toolMsg.content).toBe(`{"rows":1,"token":"next-round-credential-sentinel"}`);
  });
});

// issue #366：排队消息「立即插话」——中断当前步骤，只发出被点的那一条，其余继续排队。
describe("interjectQueuedMessage", () => {
  const convId = 120;
  const tabId = "ai-120";
  let callbacks: Array<(event: any) => void>;
  let calls: string[];

  async function startRunningTurn() {
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: convId, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { [convId]: [] },
      conversationStreaming: { [convId]: { sending: false, pendingQueue: [] } },
    });
    await useAIStore.getState().sendToTab(tabId, "web-01 磁盘快满了");
    // 当前这一步：一个正在执行的工具
    const msgs = useAIStore.getState().conversationMessages[convId];
    useAIStore.setState({
      conversationMessages: {
        [convId]: [
          msgs[0],
          {
            ...msgs[1],
            blocks: [
              {
                type: "tool",
                content: "",
                toolName: "exec",
                toolInput: '{"command":"du -xh /"}',
                toolCallId: "call-1",
                status: "running",
              },
            ],
          },
        ],
      },
      conversationStreaming: {
        [convId]: {
          sending: true,
          pendingQueue: [
            { id: "q1", text: "只看 /var/log 和 /data" },
            { id: "q2", text: "顺便看下 docker 镜像" },
          ],
        },
      },
    });
    calls.length = 0;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    callbacks = [];
    calls = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);
    vi.mocked(SendAIMessage).mockImplementation((async () => {
      calls.push("send");
    }) as any);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as any);
    vi.mocked(RemoveQueuedAIMessage).mockImplementation((async (_conv: number, id: string) => {
      calls.push(`remove:${id}`);
      return true;
    }) as any);
    // 与真实后端一致：工具执行中被取消时，cago 先等工具返回（ctx 取消 → 工具报错，作为 tool_result 发出），
    // 再发 stopped，随后仍会补发终态 done（agent/loop.go 工具批次后的 ctx.Err 检查 → cancelPartial + emitDone）。
    vi.mocked(StopAIGeneration).mockImplementation((async () => {
      calls.push("stop");
      callbacks.at(-1)?.({
        type: "tool_result",
        tool_name: "exec",
        tool_call_id: "call-1",
        content: "context canceled",
        is_error: true,
      });
      callbacks.at(-1)?.({ type: "stopped" });
      callbacks.at(-1)?.({ type: "done" });
    }) as any);
    vi.mocked(QueueAIMessage).mockImplementation((async (_conv: number, id: string) => {
      calls.push(`queue:${id}`);
    }) as any);
  });

  it("removes the item from the backend queue before stopping, then sends only that item and re-queues the rest", async () => {
    await startRunningTurn();

    await useAIStore.getState().interjectQueuedMessage(convId, "q1");
    await waitForStoreCondition(() => calls.includes("queue:q2"));

    expect(calls).toEqual(["remove:q1", "stop", "send", "queue:q2"]);
    expect(QueueAIMessage).toHaveBeenCalledWith(convId, "q2", "顺便看下 docker 镜像");

    const msgs = useAIStore.getState().conversationMessages[convId];
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "web-01 磁盘快满了"],
      ["assistant", ""],
      ["user", "只看 /var/log 和 /data"],
      ["assistant", ""],
    ]);
    const interrupted = msgs[1].blocks;
    expect(interrupted[0]).toMatchObject({ type: "tool", status: "cancelled" });
    expect(interrupted.at(-1)?.type).toBe("interjected");
    expect(useAIStore.getState().conversationStreaming[convId]).toEqual({
      sending: true,
      pendingQueue: [{ id: "q2", text: "顺便看下 docker 镜像" }],
    });

    const sent = vi.mocked(SendAIMessage).mock.calls.at(-1)![1] as Array<{ role: string; content: string }>;
    expect(sent.at(-1)).toMatchObject({ role: "user", content: "只看 /var/log 和 /data" });
    expect(sent.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "web-01 磁盘快满了",
      "只看 /var/log 和 /data",
    ]);

    // 标注随会话落盘，重新打开仍可见
    const saved = vi.mocked(SaveConversationMessages).mock.calls.flatMap((c) => c[2] as any[]);
    expect(saved.some((m) => m.blocks?.some((b: any) => b.type === "interjected"))).toBe(true);
  });

  it("does not stop or resend when the item was already consumed at a safe point", async () => {
    await startRunningTurn();
    vi.mocked(RemoveQueuedAIMessage).mockImplementation((async (_conv: number, id: string) => {
      calls.push(`remove:${id}`);
      return false;
    }) as any);

    await useAIStore.getState().interjectQueuedMessage(convId, "q1");

    expect(calls).toEqual(["remove:q1"]);
    expect(StopAIGeneration).not.toHaveBeenCalled();
  });

  it("does not stop when the turn finished on its own while the removal was in flight", async () => {
    await startRunningTurn();
    vi.mocked(RemoveQueuedAIMessage).mockImplementation((async (_conv: number, id: string) => {
      calls.push(`remove:${id}`);
      callbacks.at(-1)?.({ type: "done" });
      return true;
    }) as any);

    await useAIStore.getState().interjectQueuedMessage(convId, "q1");
    await waitForStoreCondition(() => calls.includes("send"));

    expect(StopAIGeneration).not.toHaveBeenCalled();
    const msgs = useAIStore.getState().conversationMessages[convId];
    expect(msgs[1].blocks.some((b) => b.type === "interjected")).toBe(false);
    const sent = vi.mocked(SendAIMessage).mock.calls.at(-1)![1] as Array<{ role: string; content: string }>;
    expect(sent.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "web-01 磁盘快满了",
      "只看 /var/log 和 /data",
      "顺便看下 docker 镜像",
    ]);
  });

  it("a manual stop adds no interjection notice", async () => {
    await startRunningTurn();

    await useAIStore.getState().stopGeneration(tabId);
    await waitForStoreCondition(() => calls.includes("send"));

    const msgs = useAIStore.getState().conversationMessages[convId];
    expect(msgs[1].blocks.some((b) => b.type === "interjected")).toBe(false);
  });

  // 手动停止与插话中断的是同一个工具：都按已取消显示，不能一个标失败（会话状态随之变成 error）一个标取消；
  // 停止只作用于被停的那一轮，下一轮真正失败的工具仍是失败。
  it("a manual stop marks the interrupted tool cancelled, and later failures in the next round stay failed", async () => {
    await startRunningTurn();

    await useAIStore.getState().stopGeneration(tabId);
    await waitForStoreCondition(() => calls.includes("send"));

    let msgs = useAIStore.getState().conversationMessages[convId];
    expect(msgs[1].blocks[0]).toMatchObject({ type: "tool", status: "cancelled" });

    callbacks.at(-1)?.({ type: "tool_start", tool_name: "exec", tool_input: "{}", tool_call_id: "call-2" });
    callbacks.at(-1)?.({
      type: "tool_result",
      tool_name: "exec",
      tool_call_id: "call-2",
      content: "exit status 1",
      is_error: true,
    });
    msgs = useAIStore.getState().conversationMessages[convId];
    expect(msgs.at(-1)?.blocks.find((b) => b.toolCallId === "call-2")).toMatchObject({ status: "error" });
  });
});

// 工具卡住不响应停止时，后端在停止宽限超时后补发 stopped + done（与 cago 正常取消同形），
// 并且已从运行表删除这一轮——这段时间里排队会被后端拒绝。
describe("stop while a tool does not respond", () => {
  const convId = 366;
  const tabId = "ai-366";
  let callbacks: Array<(event: any) => void>;

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    callbacks = [];
    vi.mocked(EventsOn).mockImplementation(((_eventName: string, handler: (event: any) => void) => {
      callbacks.push(handler);
      return () => {};
    }) as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined as any);
    vi.mocked(QueueAIMessage).mockRejectedValue(new Error(`会话 ${convId} 没有正在运行的生成`));
    vi.mocked(StopAIGeneration).mockImplementation((async () => {
      callbacks.at(-1)?.({ type: "stopped" });
      callbacks.at(-1)?.({ type: "done" });
    }) as any);
    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "t", meta: { type: "ai", conversationId: convId, title: "t" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: createTabState() },
      conversationMessages: { [convId]: [] },
      conversationStreaming: { [convId]: { sending: false, pendingQueue: [] } },
    });
    await useAIStore.getState().sendToTab(tabId, "跑个长任务");
    callbacks.at(-1)?.({ type: "tool_start", tool_name: "exec", tool_input: "{}", tool_call_id: "call-1" });
  });

  it("keeps a message queued while the turn is gone, then sends it once the turn ends", async () => {
    await useAIStore.getState().sendToTab(tabId, "换个思路");
    await Promise.resolve();
    await Promise.resolve();
    expect(useAIStore.getState().conversationStreaming[convId].pendingQueue.map((q) => q.text)).toEqual(["换个思路"]);

    await useAIStore.getState().stopGeneration(tabId);
    await new Promise((r) => setTimeout(r, 0));

    const s = useAIStore.getState();
    expect(s.conversationStreaming[convId]).toMatchObject({ sending: true, pendingQueue: [] });
    const users = s.conversationMessages[convId].filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual(["跑个长任务", "换个思路"]);
    expect(SendAIMessage).toHaveBeenCalledTimes(2);
  });

  it("returns to idle after the backend-issued stopped + done, with the stuck tool cancelled", async () => {
    await useAIStore.getState().stopGeneration(tabId);

    const s = useAIStore.getState();
    expect(s.conversationStreaming[convId].sending).toBe(false);
    expect(s.conversationMessages[convId].at(-1)?.blocks[0]).toMatchObject({
      toolCallId: "call-1",
      status: "cancelled",
    });

    await useAIStore.getState().sendToTab(tabId, "换个思路");
    expect(SendAIMessage).toHaveBeenCalledTimes(2);
    expect(QueueAIMessage).not.toHaveBeenCalled();
  });

  // 停止后的终态是 stopped 再 done，两者之间有间隔（实测 16–82ms）。队列若在 stopped 时就
  // 发出，新一轮与旧一轮共用事件名，旧一轮随后的 done 会被当成新一轮的终态。
  it("sends the queue only once the stopped turn's done arrives, and that done does not end the next turn", async () => {
    vi.mocked(StopAIGeneration).mockImplementation((async () => {
      callbacks.at(-1)?.({ type: "stopped" });
    }) as any);
    await useAIStore.getState().sendToTab(tabId, "换个思路");
    await Promise.resolve();

    await useAIStore.getState().stopGeneration(tabId);
    await new Promise((r) => setTimeout(r, 0));
    expect(SendAIMessage).toHaveBeenCalledTimes(1);
    expect(useAIStore.getState().conversationStreaming[convId].pendingQueue.map((q) => q.text)).toEqual(["换个思路"]);

    callbacks.at(-1)?.({ type: "done" });
    await new Promise((r) => setTimeout(r, 0));
    expect(SendAIMessage).toHaveBeenCalledTimes(2);

    callbacks.at(-1)?.({ type: "tool_start", tool_name: "exec", tool_input: "{}", tool_call_id: "call-2" });
    const s = useAIStore.getState();
    expect(s.conversationStreaming[convId]).toMatchObject({ sending: true, pendingQueue: [] });
    expect(s.conversationMessages[convId].at(-1)?.blocks.at(-1)).toMatchObject({
      toolCallId: "call-2",
      status: "running",
    });
  });

  // 后端没收下的排队消息只在前端队列里，后端自然删不掉它；用户点 × 仍要能删除，且不再随终态发出。
  it("removes a message the backend never took, and it is not sent when the turn ends", async () => {
    vi.mocked(RemoveQueuedAIMessage).mockResolvedValue(false as any);
    await useAIStore.getState().sendToTab(tabId, "换个思路");
    await new Promise((r) => setTimeout(r, 0));

    await useAIStore.getState().removeFromQueue(convId, 0);
    expect(useAIStore.getState().conversationStreaming[convId].pendingQueue).toEqual([]);

    await useAIStore.getState().stopGeneration(tabId);
    await new Promise((r) => setTimeout(r, 0));
    expect(SendAIMessage).toHaveBeenCalledTimes(1);
    expect(useAIStore.getState().conversationStreaming[convId].sending).toBe(false);
  });

  // 停止前后端已收下的排队消息：停止后后端随这一轮把它丢弃、运行表里也没有这一轮了，后端删除恒为
  // false。停止宽限里用户点 × 仍要能删除，且这一轮结束后不再随队列发出。
  it("removes a message the backend took before the stop while the stop is still winding down", async () => {
    vi.mocked(QueueAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(RemoveQueuedAIMessage).mockResolvedValue(false as any);
    let finishStop!: () => void;
    vi.mocked(StopAIGeneration).mockImplementation(
      (() =>
        new Promise<void>((resolve) => {
          finishStop = () => {
            callbacks.at(-1)?.({ type: "stopped" });
            callbacks.at(-1)?.({ type: "done" });
            resolve();
          };
        })) as any
    );
    await useAIStore.getState().sendToTab(tabId, "换个思路");
    await new Promise((r) => setTimeout(r, 0));

    const stopping = useAIStore.getState().stopGeneration(tabId);
    await useAIStore.getState().removeFromQueue(convId, 0);
    expect(useAIStore.getState().conversationStreaming[convId].pendingQueue).toEqual([]);

    finishStop();
    await stopping;
    await new Promise((r) => setTimeout(r, 0));
    expect(SendAIMessage).toHaveBeenCalledTimes(1);
    expect(useAIStore.getState().conversationStreaming[convId].sending).toBe(false);
  });

  it("interjects a message the backend never took: only that one goes out, the rest stay queued", async () => {
    vi.mocked(RemoveQueuedAIMessage).mockResolvedValue(false as any);
    await useAIStore.getState().sendToTab(tabId, "第一条");
    await useAIStore.getState().sendToTab(tabId, "第二条");
    await new Promise((r) => setTimeout(r, 0));
    const second = useAIStore.getState().conversationStreaming[convId].pendingQueue[1];

    await useAIStore.getState().interjectQueuedMessage(convId, second.id);
    await waitForStoreCondition(() => vi.mocked(SendAIMessage).mock.calls.length === 2);

    const s = useAIStore.getState();
    expect(s.conversationMessages[convId].filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "跑个长任务",
      "第二条",
    ]);
    expect(s.conversationStreaming[convId].pendingQueue.map((q) => q.text)).toEqual(["第一条"]);
  });
});

describe("lastSelectedModel default selection", () => {
  function makeProvider(overrides: Partial<ai.AIProviderInfo> & { id: number; name: string }) {
    return ai.AIProviderInfo.createFrom({
      type: "openai",
      apiBase: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "",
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
      Title: "新对话",
      ProviderType: "openai",
      Model: "gpt-5",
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

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      providers: [],
      activeProviderId: 0,
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      defaultReasoningEffort: "none",
      lastSelectedModel: null,
      sidebarTabs: [],
      activeSidebarTabId: null,
    });
  });

  it("safely parses valid localStorage entries and returns null for corrupted or malformed values", () => {
    expect(loadLastSelectedModel()).toBeNull();

    localStorage.setItem("ai_last_selected_model", "{bad json");
    expect(loadLastSelectedModel()).toBeNull();

    localStorage.setItem("ai_last_selected_model", JSON.stringify({ providerId: 0, model: "gpt-5" }));
    expect(loadLastSelectedModel()).toBeNull();

    localStorage.setItem("ai_last_selected_model", JSON.stringify({ providerId: 2, model: "  claude-opus-4-6  " }));
    expect(loadLastSelectedModel()).toEqual({ providerId: 2, model: "claude-opus-4-6" });
  });

  it("persists lastSelectedModel on selectConversationProvider and ignores failed backend updates", async () => {
    const openAI = makeProvider({
      id: 1,
      name: "OpenAI",
      type: "openai_responses",
      models: [ai.ProviderModelInput.createFrom({ id: "gpt-5", maxOutputTokens: 0, contextWindow: 0 })],
    });
    const anthropic = makeProvider({
      id: 2,
      name: "Anthropic",
      type: "anthropic",
      models: [ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 })],
    });
    const conv = makeConversation({ ID: 10, ProviderID: 1, Model: "gpt-5" });

    useAIStore.setState({ providers: [openAI, anthropic], conversations: [conv] });

    vi.mocked(SetConversationModel).mockRejectedValueOnce(new Error("network fail"));
    await useAIStore.getState().selectConversationProvider({
      conversationId: 10,
      hostTabId: "ai-10",
      providerId: 2,
      model: "claude-opus-4-6",
    });
    expect(useAIStore.getState().lastSelectedModel).toBeNull();
    expect(localStorage.getItem("ai_last_selected_model")).toBeNull();

    vi.mocked(SetConversationModel).mockResolvedValueOnce(undefined as any);
    await useAIStore.getState().selectConversationProvider({
      conversationId: 10,
      hostTabId: "ai-10",
      providerId: 2,
      model: "claude-opus-4-6",
    });
    expect(useAIStore.getState().lastSelectedModel).toEqual({ providerId: 2, model: "claude-opus-4-6" });
    expect(JSON.parse(localStorage.getItem("ai_last_selected_model")!)).toEqual({
      providerId: 2,
      model: "claude-opus-4-6",
    });
  });

  it("resolves blank tab default from valid lastSelectedModel and falls back to first valid provider model when stale", () => {
    const emptyProvider = makeProvider({ id: 1, name: "Empty", models: [] });
    const openAI = makeProvider({
      id: 2,
      name: "OpenAI",
      type: "openai_responses",
      models: [
        ai.ProviderModelInput.createFrom({ id: "gpt-5", maxOutputTokens: 0, contextWindow: 0 }),
        ai.ProviderModelInput.createFrom({ id: "gpt-4o", maxOutputTokens: 0, contextWindow: 0 }),
      ],
    });
    const anthropic = makeProvider({
      id: 3,
      name: "Anthropic",
      type: "anthropic",
      models: [ai.ProviderModelInput.createFrom({ id: "claude-sonnet-4-6", maxOutputTokens: 0, contextWindow: 0 })],
    });

    const baseState = {
      providers: [emptyProvider, openAI, anthropic],
      activeProviderId: 3,
      conversations: [],
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      defaultReasoningEffort: "none" as const,
    };

    // Valid lastSelectedModel wins over provider list order and legacy activeProviderId.
    const fromLast = resolveConversationSelection(
      { ...baseState, lastSelectedModel: { providerId: 3, model: "claude-sonnet-4-6" } },
      null,
      "sidebar-new"
    );
    expect(fromLast.providerId).toBe(3);
    expect(fromLast.model).toBe("claude-sonnet-4-6");

    // Stale model on existing provider falls back to first valid provider's first model.
    const staleModel = resolveConversationSelection(
      { ...baseState, lastSelectedModel: { providerId: 3, model: "deleted-model" } },
      null,
      "sidebar-new"
    );
    expect(staleModel.providerId).toBe(2);
    expect(staleModel.model).toBe("gpt-5");

    // Deleted provider falls back to first valid provider's first model.
    const staleProvider = resolveConversationSelection(
      { ...baseState, lastSelectedModel: { providerId: 99, model: "claude-sonnet-4-6" } },
      null,
      "sidebar-new"
    );
    expect(staleProvider.providerId).toBe(2);
    expect(staleProvider.model).toBe("gpt-5");
  });

  it("applies lastSelectedModel to newly created conversations when backend CreateConversation returns a different default", async () => {
    const openAI = makeProvider({
      id: 1,
      name: "OpenAI",
      type: "openai_responses",
      model: "gpt-5",
      models: [ai.ProviderModelInput.createFrom({ id: "gpt-5", maxOutputTokens: 0, contextWindow: 0 })],
      isActive: true,
    });
    const anthropic = makeProvider({
      id: 2,
      name: "Anthropic",
      type: "anthropic",
      model: "claude-sonnet-4-6",
      models: [
        ai.ProviderModelInput.createFrom({ id: "claude-sonnet-4-6", maxOutputTokens: 0, contextWindow: 0 }),
        ai.ProviderModelInput.createFrom({ id: "claude-opus-4-6", maxOutputTokens: 0, contextWindow: 0 }),
      ],
    });
    const tabId = "ai-new-500";

    vi.mocked(CreateConversation).mockResolvedValue(
      makeConversation({ ID: 500, ProviderID: 1, ProviderType: "openai_responses", Model: "gpt-5" })
    );
    vi.mocked(SetConversationModel).mockResolvedValue(undefined as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    // Keep ListConversations pending so we inspect the local conversation updated by createConversationForEmptyHost.
    vi.mocked(ListConversations).mockReturnValue(new Promise(() => {}) as any);

    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      providers: [openAI, anthropic],
      activeProviderId: 1,
      lastSelectedModel: { providerId: 2, model: "claude-opus-4-6" },
    });

    await useAIStore.getState().sendToTab(tabId, "hello");

    expect(SetConversationModel).toHaveBeenCalledWith(500, 2, "claude-opus-4-6");
    const created = useAIStore.getState().conversations.find((c) => c.ID === 500);
    expect(created?.ProviderID).toBe(2);
    expect(created?.Model).toBe("claude-opus-4-6");
    expect(created?.ProviderType).toBe("anthropic");
  });
});

describe("session permission mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      tabStates: {},
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      providers: [],
      activeProviderId: 0,
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      pendingPermissionModeByTab: {},
      defaultReasoningEffort: "none",
      defaultPermissionMode: "allowlist",
      lastSelectedModel: null,
      sidebarTabs: [],
      activeSidebarTabId: null,
    });
  });

  it("loads global default permission mode on checkConfigured and normalizes invalid values", async () => {
    vi.mocked(GetActiveAIProvider).mockResolvedValue({ id: 1, name: "OpenAI", model: "gpt-5" } as any);
    vi.mocked(GetCommandReviewSettings).mockResolvedValueOnce({ defaultPermissionMode: "assisted" } as any);

    await useAIStore.getState().checkConfigured();
    await waitForStoreCondition(() => useAIStore.getState().defaultPermissionMode === "assisted");

    vi.mocked(GetCommandReviewSettings).mockResolvedValueOnce({ defaultPermissionMode: "invalid-mode" } as any);
    await useAIStore.getState().loadDefaultPermissionMode();
    expect(useAIStore.getState().defaultPermissionMode).toBe("allowlist");

    useAIStore.getState().setDefaultPermissionMode("ask");
    expect(useAIStore.getState().defaultPermissionMode).toBe("ask");
  });

  it("resolves conversation and blank-tab permission mode with fallback to defaultPermissionMode", () => {
    const baseState = {
      providers: [],
      activeProviderId: 0,
      conversations: [
        conversation_entity.Conversation.createFrom({ ID: 1, PermissionMode: "assisted" }),
        conversation_entity.Conversation.createFrom({ ID: 2, PermissionMode: "" }),
      ],
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      pendingPermissionModeByTab: { "tab-a": "assisted" as const },
      defaultReasoningEffort: "none" as const,
      defaultPermissionMode: "ask" as const,
    };

    expect(resolveConversationSelection(baseState, 1, "ai-1").permissionMode).toBe("assisted");
    expect(resolveConversationSelection(baseState, 2, "ai-2").permissionMode).toBe("ask");
    expect(resolveConversationSelection(baseState, null, "tab-a").permissionMode).toBe("assisted");
    expect(resolveConversationSelection(baseState, null, "tab-b").permissionMode).toBe("ask");
  });

  it("persists pending permission mode on first send, clears pending entry, and passes permissionMode in AIContext", async () => {
    const tabId = "ai-new-700";
    vi.mocked(CreateConversation).mockResolvedValue(
      conversation_entity.Conversation.createFrom({
        ID: 700,
        Title: "新对话",
        ProviderID: 1,
        Model: "gpt-5",
        PermissionMode: "allowlist",
      })
    );
    vi.mocked(SetConversationPermissionMode).mockResolvedValue(undefined as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockReturnValue(new Promise(() => {}) as any);

    useTabStore.setState({
      tabs: [{ id: tabId, type: "ai", label: "新对话", meta: { type: "ai", conversationId: null, title: "新对话" } }],
      activeTabId: tabId,
    });
    useAIStore.setState({
      tabStates: { [tabId]: {} },
      pendingPermissionModeByTab: { [tabId]: "assisted" },
    });

    await useAIStore.getState().sendToTab(tabId, "check disk");

    expect(SetConversationPermissionMode).toHaveBeenCalledWith(700, "assisted");
    expect(useAIStore.getState().pendingPermissionModeByTab[tabId]).toBeUndefined();
    expect(useAIStore.getState().conversations.find((c) => c.ID === 700)?.PermissionMode).toBe("assisted");
    const sentContext = vi.mocked(SendAIMessage).mock.calls[0]?.[2] as { permissionMode?: string };
    expect(sentContext?.permissionMode).toBe("assisted");
  });

  it("applies pending permission mode for sidebar blank tab and forwards permissionMode in AIContext", async () => {
    const sideTabId = "sidebar-701";
    vi.mocked(CreateConversation).mockResolvedValue(
      conversation_entity.Conversation.createFrom({
        ID: 701,
        Title: "新对话",
        ProviderID: 1,
        Model: "gpt-5",
        PermissionMode: "allowlist",
      })
    );
    vi.mocked(SetConversationPermissionMode).mockResolvedValue(undefined as any);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined as any);
    vi.mocked(UpdateConversationTitle).mockResolvedValue(undefined as any);
    vi.mocked(ListConversations).mockReturnValue(new Promise(() => {}) as any);

    useAIStore.setState({
      sidebarTabs: [
        {
          id: sideTabId,
          conversationId: null,
          title: "新对话",
          createdAt: 1,
          uiState: createTabState(),
        },
      ],
      activeSidebarTabId: sideTabId,
      pendingPermissionModeByTab: { [sideTabId]: "ask" },
    });

    await useAIStore.getState().sendFromSidebarTab(sideTabId, "hello sidebar");

    expect(SetConversationPermissionMode).toHaveBeenCalledWith(701, "ask");
    expect(useAIStore.getState().pendingPermissionModeByTab[sideTabId]).toBeUndefined();
    const sentContext = vi.mocked(SendAIMessage).mock.calls[0]?.[2] as { permissionMode?: string };
    expect(sentContext?.permissionMode).toBe("ask");
  });
});
