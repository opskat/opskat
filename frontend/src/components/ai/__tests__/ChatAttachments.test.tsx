import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { AIChatContent } from "@/components/ai/AIChatContent";
import { AIChatInput, type AIChatInputHandle } from "@/components/ai/AIChatInput";
import { UserMessage } from "@/components/ai/UserMessage";
import { useAIStore, type ContentBlock } from "@/stores/aiStore";
import { useTabStore } from "@/stores/tabStore";
import { clearAttachmentPreviewCacheForTest, extractAttachmentsFromBlocks } from "@/lib/aiAttachments";
import { resetTerminalFileDropCoordinatorForTest } from "@/components/terminal/terminalFileDropCoordinator";
import { OnFileDrop } from "../../../../wailsjs/runtime/runtime";
import {
  CreateConversation,
  DeleteAIAttachment,
  ImportAIAttachmentPaths,
  QueueAIMessage,
  ReadAIAttachmentDataURL,
  SaveConversationMessages,
  SendAIMessage,
  UploadAIAttachment,
} from "../../../../wailsjs/go/ai/AI";
import { ai, ai_attachment_svc, conversation_entity } from "../../../../wailsjs/go/models";
import { createRef } from "react";
import { toast } from "sonner";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const logBlockMeta = {
  id: "222222222222222222222222.log",
  name: "nginx.log",
  mimeType: "text/plain",
  kind: "text",
  size: 1024,
};
const logBlock: ContentBlock = {
  type: "attachment",
  content: "",
  attachmentId: logBlockMeta.id,
  attachmentName: logBlockMeta.name,
  attachmentMime: logBlockMeta.mimeType,
  attachmentKind: "text",
  attachmentSize: logBlockMeta.size,
};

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

describe("AI chat attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    clearAttachmentPreviewCacheForTest();
    resetTerminalFileDropCoordinatorForTest();

    useTabStore.setState({
      tabs: [
        {
          id: "ai-tab-1",
          type: "ai",
          label: "AI",
          meta: { type: "ai", conversationId: 12, title: "AI" },
        },
      ],
      activeTabId: "ai-tab-1",
    });
    useAIStore.setState({
      configured: true,
      providers: [makeProvider()],
      activeProviderId: 1,
      conversations: [
        conversation_entity.Conversation.createFrom({ ID: 12, Title: "新对话", ProviderID: 1, Model: "gpt-5" }),
      ],
      conversationMessages: { 12: [] },
      conversationStreaming: { 12: { sending: false, pendingQueue: [] } },
      sidebarTabs: [],
      activeSidebarTabId: null,
      tabStates: { "ai-tab-1": {} },
      pendingProviderByTab: {},
      pendingModelByTab: {},
      pendingReasoningByTab: {},
      pendingPermissionModeByTab: {},
      pendingAttachmentsByTab: {},
    });
    vi.mocked(SaveConversationMessages).mockResolvedValue(undefined);
    vi.mocked(SendAIMessage).mockResolvedValue(undefined);
    vi.mocked(DeleteAIAttachment).mockResolvedValue(undefined);
    vi.mocked(CreateConversation).mockResolvedValue(
      conversation_entity.Conversation.createFrom({ ID: 99, Title: "新对话", ProviderID: 1, Model: "gpt-5" })
    );
  });

  it("picks attachments via hidden file input, previews them above the input, sends attachment-only message, and forwards to SendAIMessage", async () => {
    vi.mocked(UploadAIAttachment)
      .mockResolvedValueOnce(
        ai_attachment_svc.AttachmentMeta.createFrom({
          id: "0123456789abcdef01234567.png",
          name: "error-shot.png",
          mimeType: "image/png",
          kind: "image",
          size: 2048,
        })
      )
      .mockResolvedValueOnce(
        ai_attachment_svc.AttachmentMeta.createFrom({
          id: "0123456789abcdef01234568.log",
          name: "nginx.log",
          mimeType: "text/plain",
          kind: "text",
          size: 1024,
        })
      );

    render(<AIChatContent tabId="ai-tab-1" />);

    const sendBtn = screen.getByTestId("ai-send-button");
    const attachBtn = screen.getByTestId("ai-attach-button");
    const fileInput = screen.getByTestId("ai-attach-input") as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, "click");
    expect(sendBtn).toBeDisabled();

    // 点击按钮触发原生文件选择器，按钮本身不会卡在转圈禁用态
    fireEvent.click(attachBtn);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(attachBtn).not.toBeDisabled();

    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "error-shot.png", { type: "image/png" });
    const logFile = new File(["upstream timed out"], "nginx.log", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [pngFile, logFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("ai-composer-attachments")).toBeInTheDocument();
    });
    expect(screen.getByTestId("composer-attachment-0123456789abcdef01234567.png")).toBeInTheDocument();
    expect(await screen.findByTestId("composer-attachment-0123456789abcdef01234568.log")).toHaveTextContent(
      "nginx.log"
    );
    expect(sendBtn).not.toBeDisabled();

    // Remove the log file before sending
    fireEvent.click(screen.getByTestId("remove-attachment-0123456789abcdef01234568.log"));
    expect(screen.queryByTestId("composer-attachment-0123456789abcdef01234568.log")).toBeNull();
    expect(DeleteAIAttachment).toHaveBeenCalledWith("0123456789abcdef01234568.log");

    // Send image-only message (empty text!)
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(SendAIMessage).toHaveBeenCalledTimes(1);
    });
    const [sentConvId, sentMsgs] = vi.mocked(SendAIMessage).mock.calls[0];
    expect(sentConvId).toBe(12);
    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0].attachments).toHaveLength(1);
    expect(sentMsgs[0].attachments?.[0].id).toBe("0123456789abcdef01234567.png");
    expect(sentMsgs[0].attachments?.[0].kind).toBe("image");

    // Pending bar cleared and UserMessage now renders the image attachment thumbnail
    expect(screen.queryByTestId("ai-composer-attachments")).toBeNull();
    expect(screen.getByTestId("user-message-attachments")).toBeInTheDocument();
    expect(screen.getByTestId("message-attachment-0123456789abcdef01234567.png")).toBeInTheDocument();
  });

  it("handles native Wails drag-and-drop through the shared file drop coordinator", async () => {
    vi.mocked(ImportAIAttachmentPaths).mockResolvedValue([
      ai_attachment_svc.AttachmentMeta.createFrom({
        id: "fedcba9876543210fedcba98.conf",
        name: "app.conf",
        mimeType: "text/plain",
        kind: "text",
        size: 512,
      }),
    ]);

    render(<AIChatContent tabId="ai-tab-1" />);

    const dropHandler = vi.mocked(OnFileDrop).mock.calls.at(-1)?.[0];
    expect(dropHandler).toBeTypeOf("function");

    dropHandler!(100, 100, ["/tmp/app.conf"]);

    await waitFor(() => {
      expect(ImportAIAttachmentPaths).toHaveBeenCalledWith(["/tmp/app.conf"]);
      expect(screen.getByTestId("composer-attachment-fedcba9876543210fedcba98.conf")).toHaveTextContent("app.conf");
    });
  });

  // Inactive AI tabs stay mounted on top of each other, only hidden.
  it("does not take files dropped while its tab is hidden", () => {
    render(
      <div style={{ visibility: "hidden" }}>
        <AIChatContent tabId="ai-tab-1" />
      </div>
    );
    vi.mocked(OnFileDrop).mock.calls.at(-1)![0](0, 0, ["/tmp/app.conf"]);
    expect(ImportAIAttachmentPaths).not.toHaveBeenCalled();
  });

  it("rejects oversized files without calling UploadAIAttachment", async () => {
    render(<AIChatContent tabId="ai-tab-1" />);

    const bigFile = new File(["x"], "huge.log", { type: "text/plain" });
    Object.defineProperty(bigFile, "size", { value: 11 * 1024 * 1024 });

    fireEvent.change(screen.getByTestId("ai-attach-input"), { target: { files: [bigFile] } });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
    expect(UploadAIAttachment).not.toHaveBeenCalled();
  });

  it("forwards pasted image files from AIChatInput and allows empty submit when canSubmitWhenEmpty is true", () => {
    const onPasteFiles = vi.fn();
    const onSubmit = vi.fn();
    const inputRef = createRef<AIChatInputHandle>();

    render(
      <AIChatInput
        ref={inputRef}
        onSubmit={onSubmit}
        onPasteFiles={onPasteFiles}
        canSubmitWhenEmpty={true}
        sendOnEnter={true}
      />
    );

    const textbox = screen.getByTestId("ai-chat-input");
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "clip.png", { type: "image/png" });

    fireEvent.paste(textbox, {
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => pngFile }],
        files: [pngFile],
        getData: () => "",
      },
    });

    expect(onPasteFiles).toHaveBeenCalledWith([pngFile]);

    inputRef.current?.submit();
    expect(onSubmit).toHaveBeenCalledWith("");
  });

  // On Windows, Wails resolves the dropped paths from this same DOM drop event and then calls the
  // coordinator, so handling the event here as well would attach every file twice.
  it("leaves a DOM drop to the native file drop", () => {
    render(<AIChatContent tabId="ai-tab-1" />);
    const file = new File(["x"], "app.log", { type: "text/plain" });
    const dataTransfer = { types: ["Files"], files: [file], dropEffect: "none" };

    fireEvent.dragOver(screen.getByTestId("ai-composer"), { dataTransfer });
    expect(screen.getByTestId("ai-composer-drop-overlay")).toBeInTheDocument();
    fireEvent.drop(screen.getByTestId("ai-composer"), { dataTransfer });
    expect(screen.queryByTestId("ai-composer-drop-overlay")).toBeNull();
    expect(screen.getByTestId("ai-attach-button")).not.toBeDisabled(); // disabled while files are being read
  });

  it("keeps the files added before one that fails, and shows why it failed", async () => {
    vi.mocked(UploadAIAttachment)
      .mockResolvedValueOnce(ai_attachment_svc.AttachmentMeta.createFrom(logBlockMeta))
      .mockRejectedValueOnce(new Error("附件内容为空"));
    render(<AIChatContent tabId="ai-tab-1" />);

    fireEvent.change(screen.getByTestId("ai-attach-input"), {
      target: { files: [new File(["a"], "nginx.log"), new File([""], "empty.log")] },
    });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("附件内容为空"));
    expect(screen.getByTestId(`composer-attachment-${logBlockMeta.id}`)).toBeInTheDocument();
  });

  describe("pasting", () => {
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });
    const paste = (data: Record<string, string>) => {
      const onPasteFiles = vi.fn();
      render(<AIChatInput onSubmit={vi.fn()} onPasteFiles={onPasteFiles} sendOnEnter />);
      fireEvent.paste(screen.getByTestId("ai-chat-input"), {
        clipboardData: {
          items: [{ kind: "file", getAsFile: () => image }],
          files: [image],
          types: [...Object.keys(data), "Files"],
          getData: (type: string) => data[type] ?? "",
        },
      });
      return onPasteFiles;
    };

    it("pastes the text of spreadsheet cells, not the picture Office puts next to it", () => {
      expect(paste({ "text/plain": "a\tb", "text/html": "<table></table>" })).not.toHaveBeenCalled();
    });

    it("attaches an image copied from a web page", () => {
      expect(paste({ "text/html": "<img src='x'>" })).toHaveBeenCalledWith([image]);
    });

    it("attaches a file copied in the file manager, whose name comes along as text", () => {
      expect(paste({ "text/plain": "image.png" })).toHaveBeenCalledWith([image]);
    });
  });

  describe("editing and resending a message with attachments", () => {
    const seed = (content: string) =>
      useAIStore.setState({
        conversationMessages: { 12: [{ id: "m1", role: "user", content, blocks: [logBlock] }] },
      });
    const sentAttachments = async () => {
      await waitFor(() => expect(SendAIMessage).toHaveBeenCalledTimes(1));
      return vi.mocked(SendAIMessage).mock.calls[0][1].at(-1)?.attachments;
    };

    it("sends the edited message without the attachments the user removed", async () => {
      seed("看看日志");
      render(<AIChatContent tabId="ai-tab-1" />);
      fireEvent.click(screen.getByTitle("ai.editMessage"));
      fireEvent.click(screen.getByTestId(`remove-attachment-${logBlock.attachmentId}`));
      await waitFor(() => expect(screen.getByTestId("ai-send-button")).not.toBeDisabled());
      fireEvent.click(screen.getByTestId("ai-send-button"));
      expect(await sentAttachments()).toBeUndefined();
    });

    it("still has the message's attachments when a reload restored the edit", () => {
      seed("看看日志");
      useAIStore.setState({
        sidebarTabs: [
          {
            id: "side-1",
            conversationId: 12,
            title: "AI",
            createdAt: 1,
            uiState: {
              inputDraft: { content: "看看日志" },
              scrollTop: 0,
              editTarget: { conversationId: 12, messageIndex: 0, draft: { content: "看看日志" } },
            },
          },
        ],
        activeSidebarTabId: "side-1",
      });
      render(<AIChatContent sideTabId="side-1" conversationId={12} />);
      expect(screen.getByTestId(`composer-attachment-${logBlock.attachmentId}`)).toBeInTheDocument();
    });

    it("resends an attachment-only message", async () => {
      seed("");
      render(<AIChatContent tabId="ai-tab-1" />);
      fireEvent.click(screen.getByTitle("ai.resendMessage"));
      expect(await sentAttachments()).toHaveLength(1);
    });
  });

  it("drops the staged attachments when the sidebar tab switches to another conversation", () => {
    useAIStore.setState({
      sidebarTabs: [
        {
          id: "side-1",
          conversationId: 12,
          title: "AI",
          createdAt: 1,
          uiState: { inputDraft: { content: "draft" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "side-1",
      pendingAttachmentsByTab: { "side-1": extractAttachmentsFromBlocks([logBlock]) },
    });
    useAIStore.getState().bindSidebarTabToConversation("side-1", 77);
    expect(useAIStore.getState().pendingAttachmentsByTab["side-1"]).toBeUndefined();
  });

  describe("while a reply is being generated", () => {
    const [attachment] = extractAttachmentsFromBlocks([logBlock]);
    const queue = () => useAIStore.getState().conversationStreaming[12].pendingQueue;
    beforeEach(() => {
      useAIStore.setState({ conversationStreaming: { 12: { sending: true, pendingQueue: [] } } });
      vi.mocked(QueueAIMessage).mockResolvedValue(undefined);
    });

    it("keeps later messages behind a queued one that has attachments", async () => {
      await useAIStore.getState().sendToTab("ai-tab-1", "看日志", [attachment]);
      await useAIStore.getState().sendToTab("ai-tab-1", "重点看 502");
      expect(queue().map((item) => [item.text, item.heldLocally])).toEqual([
        ["看日志", true],
        ["重点看 502", true],
      ]);
      expect(QueueAIMessage).not.toHaveBeenCalled();
    });

    it("lists an attachment-only message by file name without making the name its text", async () => {
      await useAIStore.getState().sendToTab("ai-tab-1", "", [attachment]);
      render(<AIChatContent tabId="ai-tab-1" />);
      expect(screen.getByText("nginx.log")).toBeInTheDocument();
      expect(queue()[0].text).toBe("");
    });
  });

  it("loads thumbnail lazily in UserMessage and opens image lightbox on click", async () => {
    vi.mocked(ReadAIAttachmentDataURL).mockResolvedValue("data:image/png;base64,iVBORw0KGgo=");

    render(
      <UserMessage
        convId={12}
        msg={{
          id: "m1",
          role: "user",
          content: "看看这张截图",
          blocks: [
            {
              type: "attachment",
              content: "",
              attachmentId: "111111111111111111111111.png",
              attachmentName: "cpu-spike.png",
              attachmentMime: "image/png",
              attachmentKind: "image",
              attachmentSize: 4096,
            },
          ],
        }}
      />
    );

    const thumbBox = screen.getByTestId("message-attachment-111111111111111111111111.png");
    await waitFor(() => {
      expect(within(thumbBox).getByRole("img")).toHaveAttribute("src", "data:image/png;base64,iVBORw0KGgo=");
    });

    fireEvent.click(within(thumbBox).getByRole("button"));
    await waitFor(() => {
      expect(screen.getByTestId("attachment-lightbox-image")).toHaveAttribute(
        "src",
        "data:image/png;base64,iVBORw0KGgo="
      );
    });
  });
});
