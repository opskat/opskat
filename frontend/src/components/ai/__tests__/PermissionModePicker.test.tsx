import { createRef } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import type { Editor } from "@tiptap/react";
import i18n from "@/i18n";
import { PermissionModePicker, type PermissionModePickerHandle } from "@/components/ai/PermissionModePicker";
import { AIChatInput } from "@/components/ai/AIChatInput";
import { useAIStore } from "@/stores/aiStore";
import { useAssetStore } from "@/stores/assetStore";
import { useTabStore } from "@/stores/tabStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { SetConversationPermissionMode } from "../../../../wailsjs/go/ai/AI";
import { GetCommandReviewState } from "../../../../wailsjs/go/extension/Extension";
import { asset_entity, command_review_svc, conversation_entity, group_entity } from "../../../../wailsjs/go/models";

function makeConversation(overrides: Partial<conversation_entity.Conversation> & { ID: number }) {
  return conversation_entity.Conversation.createFrom({
    Title: "Chat",
    ProviderType: "openai",
    Model: "gpt-5",
    ProviderID: 1,
    ReasoningEffort: "none",
    PermissionMode: "allowlist",
    SessionData: "",
    ExternalSessionID: "",
    WorkDir: "",
    Status: 1,
    Createtime: 0,
    Updatetime: 0,
    ...overrides,
  });
}

describe("PermissionModePicker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useSettingsUiStore.setState({ activeTab: "ai", focusSection: null, extensionDetail: null });
    useAssetStore.setState({ assets: [], groups: [] });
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
      pendingPermissionModeByTab: {},
      defaultReasoningEffort: "none",
      defaultPermissionMode: "allowlist",
      lastSelectedModel: null,
      sidebarTabs: [],
      activeSidebarTabId: null,
    });
    vi.mocked(SetConversationPermissionMode).mockResolvedValue(undefined);
    vi.mocked(GetCommandReviewState).mockResolvedValue(
      command_review_svc.State.createFrom({
        reviewers: [],
        selected: "jev",
        active: "jev",
        problem: "",
      })
    );
  });

  it("renders the modes with shortcut header and switches mode for an existing conversation", async () => {
    const user = userEvent.setup();
    const conv = makeConversation({ ID: 10, PermissionMode: "allowlist" });
    useAIStore.setState({ conversations: [conv] });

    render(<PermissionModePicker conversationId={10} hostTabId="ai-10" />);

    const trigger = screen.getByTestId("ai-permission-mode-picker");
    expect(trigger).toHaveAttribute("data-mode", "allowlist");
    expect(trigger).toHaveTextContent("ai.permissionModeAllowlist");

    await user.click(trigger);

    expect(screen.getByText("ai.permissionModeShortcutHint")).toBeInTheDocument();
    expect(screen.getByText("ai.permissionModeRecommended")).toBeInTheDocument();

    const options = screen.getAllByTestId("ai-permission-mode-option");
    expect(options.map((el) => el.getAttribute("data-mode"))).toEqual(["follow", "ask", "allowlist", "assisted"]);

    await user.click(options[3]); // assisted

    await waitFor(() => {
      expect(SetConversationPermissionMode).toHaveBeenCalledWith(10, "assisted");
    });
    expect(useAIStore.getState().conversations[0].PermissionMode).toBe("assisted");
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "assisted");
    expect(screen.getByTestId("ai-permission-mode-picker").className).toContain("text-primary");
  });

  it("stores pending mode by hostTabId when conversationId is null", async () => {
    const user = userEvent.setup();

    render(<PermissionModePicker conversationId={null} hostTabId="sidebar-blank" />);

    const trigger = screen.getByTestId("ai-permission-mode-picker");
    expect(trigger).toHaveAttribute("data-mode", "follow");

    await user.click(trigger);
    await user.click(screen.getAllByTestId("ai-permission-mode-option")[1]); // ask

    expect(SetConversationPermissionMode).not.toHaveBeenCalled();
    expect(useAIStore.getState().pendingPermissionModeByTab["sidebar-blank"]).toBe("ask");
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "ask");
  });

  it("cycles ask -> allowlist -> assisted -> follow asset -> ask via imperative handle", async () => {
    const pickerRef = createRef<PermissionModePickerHandle>();
    const conv = makeConversation({ ID: 12, PermissionMode: "ask" });
    useAIStore.setState({ conversations: [conv] });

    render(<PermissionModePicker ref={pickerRef} conversationId={12} hostTabId="ai-12" />);
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "ask");

    // ask -> allowlist
    act(() => pickerRef.current?.cycleMode());
    await waitFor(() => expect(SetConversationPermissionMode).toHaveBeenCalledWith(12, "allowlist"));
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "allowlist");

    // allowlist -> assisted
    act(() => pickerRef.current?.cycleMode());
    await waitFor(() => expect(SetConversationPermissionMode).toHaveBeenCalledWith(12, "assisted"));
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "assisted");

    // assisted -> follow asset
    act(() => pickerRef.current?.cycleMode());
    await waitFor(() => expect(SetConversationPermissionMode).toHaveBeenCalledWith(12, ""));
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "follow");

    // follow asset -> ask
    act(() => pickerRef.current?.cycleMode());
    await waitFor(() => expect(SetConversationPermissionMode).toHaveBeenCalledWith(12, "ask"));
    expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "ask");
  });

  it("cycles mode on Shift+Tab inside AIChatInput unless a mention suggestion popup is open", async () => {
    const pickerRef = createRef<PermissionModePickerHandle>();
    const editorRef = { current: null as Editor | null };
    useAssetStore.setState({
      assets: [asset_entity.Asset.createFrom({ ID: 42, Name: "prod-db", Type: "mysql", GroupID: 0 })],
      groups: [],
    });
    const conv = makeConversation({ ID: 13, PermissionMode: "allowlist" });
    useAIStore.setState({ conversations: [conv] });

    render(
      <div>
        <AIChatInput
          onSubmit={vi.fn()}
          sendOnEnter={true}
          editorRef={editorRef}
          onCyclePermissionMode={() => pickerRef.current?.cycleMode()}
        />
        <PermissionModePicker ref={pickerRef} conversationId={13} hostTabId="ai-13" />
      </div>
    );

    await waitFor(() => expect(editorRef.current).not.toBeNull());
    const editor = screen.getByRole("textbox");
    await userEvent.click(editor);

    // Shift+Tab cycles allowlist -> assisted
    fireEvent.keyDown(editor, { key: "Tab", code: "Tab", shiftKey: true });
    await waitFor(() => expect(SetConversationPermissionMode).toHaveBeenCalledWith(13, "assisted"));

    // Open @ mention suggestion popup: Shift+Tab should NOT cycle the mode while popup is active
    await userEvent.keyboard("@prod");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    fireEvent.keyDown(editor, { key: "Tab", code: "Tab", shiftKey: true });
    expect(SetConversationPermissionMode).not.toHaveBeenCalledWith(13, "ask");
  });

  it("shows asset security ceiling indicator on trigger and dropdown when linked asset or parent group caps mode", async () => {
    const user = userEvent.setup();
    useAssetStore.setState({
      groups: [group_entity.Group.createFrom({ ID: 5, ParentID: 0, Name: "Prod", permissionMode: "default" })],
      assets: [
        asset_entity.Asset.createFrom({ ID: 99, Name: "prod-web", Type: "ssh", GroupID: 5, permissionMode: "" }),
      ],
    });
    const conv = makeConversation({ ID: 14, PermissionMode: "assisted" });
    useAIStore.setState({ conversations: [conv] });

    render(<PermissionModePicker conversationId={14} hostTabId="sidebar-14" linkedAssetId={99} />);

    // Trigger displays capped badge immediately
    expect(screen.getByTestId("ai-permission-mode-capped")).toHaveTextContent("ai.permissionModeCappedShort");

    // Dropdown shows inline capped hint banner
    await user.click(screen.getByTestId("ai-permission-mode-picker"));
    expect(screen.getByTestId("ai-permission-mode-capped-hint")).toHaveTextContent("ai.permissionModeCappedHint");

    // Switching down to allowlist (within ceiling "default") clears the cap indicator
    await user.click(screen.getAllByTestId("ai-permission-mode-option")[2]); // allowlist
    await waitFor(() => expect(screen.queryByTestId("ai-permission-mode-capped")).not.toBeInTheDocument());
  });

  it("follows the linked asset until a mode is picked, and can go back to following", async () => {
    const user = userEvent.setup();
    useAssetStore.setState({
      groups: [],
      assets: [asset_entity.Asset.createFrom({ ID: 7, Name: "web-01", Type: "ssh", permissionMode: "autopilot" })],
    });
    useAIStore.setState({ conversations: [makeConversation({ ID: 17, PermissionMode: "" })] });
    render(<PermissionModePicker conversationId={17} hostTabId="sidebar-17" linkedAssetId={7} />);

    const trigger = screen.getByTestId("ai-permission-mode-picker");
    expect(trigger).toHaveTextContent("ai.permissionModeFollow");
    expect(trigger.title).toContain("ai.permissionModeFollowHint");
    expect(screen.queryByTestId("ai-permission-mode-capped")).not.toBeInTheDocument();

    // The default mode is selectable on its own: picking it is a choice that overrides the asset.
    await user.click(trigger);
    await user.click(screen.getAllByTestId("ai-permission-mode-option")[2]); // allowlist
    await waitFor(() => expect(trigger).toHaveAttribute("data-mode", "allowlist"));

    await user.click(trigger);
    await user.click(screen.getAllByTestId("ai-permission-mode-option")[0]); // follow asset
    await waitFor(() => expect(SetConversationPermissionMode).toHaveBeenLastCalledWith(17, ""));
    expect(trigger).toHaveAttribute("data-mode", "follow");
  });

  it("shows reviewer unconfigured warning and navigates to AI command-review settings on click", async () => {
    const user = userEvent.setup();
    vi.mocked(GetCommandReviewState).mockResolvedValue(
      command_review_svc.State.createFrom({
        reviewers: [],
        selected: "",
        active: "",
        problem: "not_configured",
      })
    );
    const conv = makeConversation({ ID: 15, PermissionMode: "assisted" });
    useAIStore.setState({ conversations: [conv] });

    render(<PermissionModePicker conversationId={15} hostTabId="ai-15" />);

    await waitFor(() => expect(GetCommandReviewState).toHaveBeenCalled());

    await user.click(screen.getByTestId("ai-permission-mode-picker"));

    const warning = await screen.findByTestId("ai-permission-mode-reviewer-warning");
    expect(warning).toHaveTextContent("ai.permissionModeReviewerUnconfigured");

    await user.click(screen.getByTestId("ai-permission-mode-configure-reviewer"));

    expect(useTabStore.getState().tabs.some((tab) => tab.id === "settings")).toBe(true);
    expect(useSettingsUiStore.getState().activeTab).toBe("ai");
    expect(useSettingsUiStore.getState().focusSection).toBe("command-review");
  });

  it("surfaces toast error and keeps previous mode when backend IPC fails", async () => {
    const user = userEvent.setup();
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
    vi.mocked(SetConversationPermissionMode).mockRejectedValueOnce(new Error("db error"));
    const conv = makeConversation({ ID: 16, PermissionMode: "allowlist" });
    useAIStore.setState({ conversations: [conv] });

    try {
      render(<PermissionModePicker conversationId={16} hostTabId="ai-16" />);

      await user.click(screen.getByTestId("ai-permission-mode-picker"));
      await user.click(screen.getAllByTestId("ai-permission-mode-option")[1]); // ask

      await waitFor(() => {
        expect(toastErrorSpy).toHaveBeenCalledWith(i18n.t("ai.switchPermissionModeFailed"));
      });
      expect(useAIStore.getState().conversations[0].PermissionMode).toBe("allowlist");
      expect(screen.getByTestId("ai-permission-mode-picker")).toHaveAttribute("data-mode", "allowlist");
    } finally {
      toastErrorSpy.mockRestore();
    }
  });
});
