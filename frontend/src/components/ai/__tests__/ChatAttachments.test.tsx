import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { AIChatContent } from "@/components/ai/AIChatContent";
import { AIChatInput, type AIChatInputHandle } from "@/components/ai/AIChatInput";
import { UserMessage } from "@/components/ai/UserMessage";
import { useAIStore } from "@/stores/aiStore";
import { useTabStore } from "@/stores/tabStore";
import { clearAttachmentPreviewCacheForTest } from "@/lib/aiAttachments";
import { resetTerminalFileDropCoordinatorForTest } from "@/components/terminal/terminalFileDropCoordinator";
import { OnFileDrop } from "../../../../wailsjs/runtime/runtime";
import {
  CreateConversation,
  DeleteAIAttachment,
  ImportAIAttachmentPaths,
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

describe("PR 5: AI chat attachments & pasted images", () => {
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

  it("picks attachments via hidden file input, previews in Composer Tier 1, sends attachment-only message, and forwards to SendAIMessage", async () => {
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
    expect(screen.getByTestId("composer-attachment-0123456789abcdef01234568.log")).toHaveTextContent("nginx.log");
    expect(sendBtn).not.toBeDisabled();

    // Remove the log file before sending
    fireEvent.click(screen.getByTestId("remove-attachment-0123456789abcdef01234568.log"));
    expect(screen.queryByTestId("composer-attachment-0123456789abcdef01234568.log")).toBeNull();
    expect(DeleteAIAttachment).toHaveBeenCalledWith(12, "0123456789abcdef01234568.log");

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
      expect(ImportAIAttachmentPaths).toHaveBeenCalledWith(12, ["/tmp/app.conf"]);
      expect(screen.getByTestId("composer-attachment-fedcba9876543210fedcba98.conf")).toHaveTextContent("app.conf");
    });
  });

  it("rejects oversized files dropped on the composer without calling UploadAIAttachment", async () => {
    render(<AIChatContent tabId="ai-tab-1" />);

    const composer = screen.getByTestId("ai-composer");
    const bigFile = new File(["x"], "huge.log", { type: "text/plain" });
    Object.defineProperty(bigFile, "size", { value: 11 * 1024 * 1024 });

    fireEvent.drop(composer, {
      dataTransfer: {
        types: ["Files"],
        files: [bigFile],
      },
    });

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
