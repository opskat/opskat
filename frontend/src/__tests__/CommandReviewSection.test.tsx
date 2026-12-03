import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandReviewSection } from "../components/settings/CommandReviewSection";
import { BUILTIN_LLM_REVIEWER } from "@/lib/commandReview";
import { useAIStore } from "@/stores/aiStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { EventsOff, EventsOn } from "../../wailsjs/runtime/runtime";
import {
  GetCommandReviewSettings,
  SaveBuiltinCommandReviewerConfig,
  SaveCommandReviewTimeout,
  SaveDefaultAIPermissionMode,
} from "../../wailsjs/go/system/System";
import { GetCommandReviewState, SetCommandReviewer, TestCommandReviewer } from "../../wailsjs/go/extension/Extension";
import { ListAIProviders } from "../../wailsjs/go/ai/AI";
import type { ai } from "../../wailsjs/go/models";

const toastError = vi.hoisted(() => vi.fn());
const notifySuccess = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError, warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/notify", () => ({ notifySuccess, notifyCopied: vi.fn() }));

const reviewer = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  displayName: name.toUpperCase(),
  version: "1.0.0",
  usable: true,
  signed: true,
  ...over,
});

const state = (over: Record<string, unknown> = {}) =>
  ({ reviewers: [reviewer("jev")], selected: "", active: "jev", problem: "", ...over }) as never;

async function renderSection() {
  await act(async () => {
    render(<CommandReviewSection />);
  });
}

describe("CommandReviewSection", () => {
  beforeEach(() => {
    toastError.mockClear();
    notifySuccess.mockClear();
    useAIStore.setState({ providers: [] });
    useSettingsUiStore.setState({ activeTab: "ai", extensionDetail: null, focusSection: null });
    vi.mocked(GetCommandReviewState).mockReset().mockResolvedValue(state());
    vi.mocked(GetCommandReviewSettings)
      .mockReset()
      .mockResolvedValue({ timeoutMs: 5000, lastFailReason: "", lastFailAt: 0 } as never);
    vi.mocked(SaveCommandReviewTimeout).mockReset().mockResolvedValue(undefined);
    vi.mocked(SaveDefaultAIPermissionMode).mockReset().mockResolvedValue(undefined);
    vi.mocked(SaveBuiltinCommandReviewerConfig).mockReset().mockResolvedValue(undefined);
    vi.mocked(SetCommandReviewer).mockReset().mockResolvedValue(undefined);
    vi.mocked(TestCommandReviewer)
      .mockReset()
      .mockResolvedValue({ outcome: "pass", duration_ms: 120 } as never);
    vi.mocked(ListAIProviders)
      .mockReset()
      .mockResolvedValue([] as never);
  });

  it("显示在用的审核扩展；它的设置（含保存并测试）在扩展详情里，这里给入口", async () => {
    await renderSection();
    expect(screen.getByTestId("command-reviewer-active")).toHaveTextContent("JEV");
    expect(screen.queryByTestId("command-review-problem")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "commandReview.settings.configureReviewer" }));
    expect(useSettingsUiStore.getState().activeTab).toBe("extensions");
    expect(useSettingsUiStore.getState().extensionDetail).toBe("jev");
  });

  it("写明命令原样发给审核器，含其中的密码与密钥", async () => {
    await renderSection();
    expect(screen.getByTestId("command-review-disclosure")).toHaveTextContent("commandReview.settings.disclosure");
  });

  it("在用的审核器设置没填完时提示未配置，并能打开它的设置", async () => {
    vi.mocked(GetCommandReviewState).mockResolvedValue(state({ problem: "not_configured" }));
    useSettingsUiStore.setState({ activeTab: "ai", extensionDetail: null });
    await renderSection();
    const notice = screen.getByTestId("command-review-not-configured");
    expect(notice).toHaveTextContent("commandReview.settings.notConfigured");

    fireEvent.click(within(notice).getByRole("button", { name: "commandReview.settings.openReviewerSettings" }));
    expect(useSettingsUiStore.getState().activeTab).toBe("extensions");
    expect(useSettingsUiStore.getState().extensionDetail).toBe("jev");
  });

  it("没有审核扩展时提示去安装，并说明辅助审批和 Autopilot 会转到默认", async () => {
    vi.mocked(GetCommandReviewState).mockResolvedValue(state({ reviewers: [], active: "", problem: "no_reviewer" }));
    await renderSection();
    expect(screen.getByTestId("command-review-problem")).toHaveTextContent("commandReview.settings.noReviewer");
  });

  it("启用了多个审核扩展时让用户选一个；用不了的不能选并写明原因", async () => {
    vi.mocked(GetCommandReviewState).mockResolvedValue(
      state({
        reviewers: [
          reviewer("a"),
          reviewer("b", { signed: false }),
          reviewer("bad", { usable: false, reason: "digest_mismatch" }),
        ],
        active: "",
        problem: "no_reviewer",
      })
    );
    await renderSection();
    expect(screen.getByTestId("command-review-problem")).toHaveTextContent("commandReview.settings.selectReviewer");
    expect(screen.getByTestId("command-reviewer-b")).toHaveTextContent("commandReview.settings.unsigned");
    expect(screen.getByTestId("command-reviewer-bad")).toBeDisabled();
    expect(screen.getByTestId("command-reviewer-unusable")).toHaveTextContent(
      "commandReview.settings.reviewerUnusable"
    );

    vi.mocked(GetCommandReviewState).mockResolvedValue(
      state({ reviewers: [reviewer("a"), reviewer("b")], selected: "a", active: "a" })
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("command-reviewer-a"));
    });
    expect(SetCommandReviewer).toHaveBeenCalledWith("a");
  });

  it("保存超时，超出范围不保存", async () => {
    await renderSection();
    const input = screen.getByLabelText("commandReview.settings.timeout");
    fireEvent.change(input, { target: { value: "500" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "commandReview.settings.save" }));
    });
    expect(SaveCommandReviewTimeout).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "8000" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "commandReview.settings.save" }));
    });
    expect(SaveCommandReviewTimeout).toHaveBeenCalledWith(8000);
  });

  it("显示最近一次审核失败", async () => {
    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 5000,
      lastFailReason: "invalid_api_key",
      lastFailAt: 1,
    } as never);
    await renderSection();
    expect(screen.getByTestId("command-review-last-fail")).toHaveTextContent("commandReview.settings.lastFail");
  });

  it("打开着时随审核状态事件实时出现失败、恢复后消失，不重新挂载", async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    vi.mocked(EventsOn).mockImplementation(((event: string, handler: (data: unknown) => void) => {
      handlers.set(event, handler);
      return vi.fn();
    }) as never);
    const { unmount } = await act(async () => render(<CommandReviewSection />));
    expect(screen.queryByTestId("command-review-last-fail")).toBeNull();
    const fetches = vi.mocked(GetCommandReviewSettings).mock.calls.length;

    act(() => handlers.get("command-review:status")?.({ lastFailReason: "timeout", lastFailAt: 1700000000000 }));
    expect(screen.getByTestId("command-review-last-fail")).toHaveTextContent("commandReview.settings.lastFail");

    act(() => handlers.get("command-review:status")?.({ lastFailReason: "", lastFailAt: 0 }));
    expect(screen.queryByTestId("command-review-last-fail")).toBeNull();
    expect(GetCommandReviewSettings).toHaveBeenCalledTimes(fetches);

    unmount();
    expect(EventsOff).toHaveBeenCalledWith("command-review:status");
  });

  it("状态事件早于设置读取的回包到达时，不被回包里读取时的旧状态盖掉", async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    vi.mocked(EventsOn).mockImplementation(((event: string, handler: (data: unknown) => void) => {
      handlers.set(event, handler);
      return vi.fn();
    }) as never);
    let answer: (v: unknown) => void = () => {};
    vi.mocked(GetCommandReviewSettings).mockReturnValue(new Promise((r) => (answer = r)) as never);
    await renderSection();

    // 后端读完状态（还没失败）之后才出现失败：事件先到，回包后到。
    act(() => handlers.get("command-review:status")?.({ lastFailReason: "timeout", lastFailAt: 1700000000000 }));
    await act(async () => answer({ timeoutMs: 5000, lastFailReason: "", lastFailAt: 0 }));
    expect(screen.getByTestId("command-review-last-fail")).toHaveTextContent("commandReview.settings.lastFail");

    // 保存超时后重新读取同样不能盖掉已推送的状态。
    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 8000,
      lastFailReason: "",
      lastFailAt: 0,
    } as never);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "commandReview.settings.save" }));
    });
    expect(screen.getByTestId("command-review-last-fail")).toHaveTextContent("commandReview.settings.lastFail");
  });

  it("支持切换默认会话权限模式并同步到 aiStore", async () => {
    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 5000,
      lastFailReason: "",
      lastFailAt: 0,
      defaultPermissionMode: "read_only",
    } as never);
    const setDefaultPermissionMode = vi.fn();
    useAIStore.setState({ setDefaultPermissionMode } as never);

    await renderSection();
    expect(screen.getByTestId("default-permission-mode-section")).toBeInTheDocument();
    expect(screen.getByTestId("default-permission-mode-read_only")).toHaveAttribute("aria-checked", "true");

    await act(async () => {
      fireEvent.click(screen.getByTestId("default-permission-mode-assisted"));
    });

    expect(SaveDefaultAIPermissionMode).toHaveBeenCalledWith("assisted");
    expect(setDefaultPermissionMode).toHaveBeenCalledWith("assisted");
    expect(notifySuccess).toHaveBeenCalledWith("commandReview.settings.defaultPermissionModeSaved");
    expect(screen.getByTestId("default-permission-mode-assisted")).toHaveAttribute("aria-checked", "true");

    useAIStore.setState({ setDefaultPermissionMode: undefined } as never);
  });

  it("内置 AI 审核器激活时隐藏扩展详情按钮、展示内联配置，无供应商时引导添加供应商", async () => {
    vi.mocked(GetCommandReviewState).mockResolvedValue(
      state({
        reviewers: [reviewer(BUILTIN_LLM_REVIEWER, { displayName: "Built-in AI" })],
        selected: BUILTIN_LLM_REVIEWER,
        active: BUILTIN_LLM_REVIEWER,
      })
    );

    await renderSection();

    expect(screen.queryByRole("button", { name: "commandReview.settings.configureReviewer" })).toBeNull();
    expect(screen.getByTestId("builtin-reviewer-config")).toBeInTheDocument();
    expect(ListAIProviders).toHaveBeenCalledTimes(1);

    const banner = screen.getByTestId("builtin-reviewer-no-provider");
    expect(banner).toHaveTextContent("commandReview.settings.builtinNoProviderHint");

    fireEvent.click(within(banner).getByRole("button", { name: "commandReview.settings.builtinOpenProviders" }));
    expect(useSettingsUiStore.getState().activeTab).toBe("ai");
    expect(useSettingsUiStore.getState().focusSection).toBe("ai-providers");
    expect(useSettingsUiStore.getState().extensionDetail).toBeNull();
  });

  it("内置 AI 审核器未配置时点击去填写设置跳转到 ai-providers 而非扩展详情", async () => {
    vi.mocked(GetCommandReviewState).mockResolvedValue(
      state({
        reviewers: [reviewer(BUILTIN_LLM_REVIEWER, { displayName: "Built-in AI" })],
        selected: BUILTIN_LLM_REVIEWER,
        active: BUILTIN_LLM_REVIEWER,
        problem: "not_configured",
      })
    );
    useSettingsUiStore.setState({ activeTab: "ai", extensionDetail: null, focusSection: null });

    await renderSection();

    const notice = screen.getByTestId("command-review-not-configured");
    fireEvent.click(within(notice).getByRole("button", { name: "commandReview.settings.openReviewerSettings" }));
    expect(useSettingsUiStore.getState().activeTab).toBe("ai");
    expect(useSettingsUiStore.getState().focusSection).toBe("ai-providers");
    expect(useSettingsUiStore.getState().extensionDetail).toBeNull();
  });

  it("内置 AI 审核器保存供应商、模型与思考深度配置，并保留不在列表中的已保存模型", async () => {
    const user = userEvent.setup();
    const providers = [
      {
        id: 1,
        name: "OpenAI",
        type: "openai",
        model: "gpt-4.1-mini",
        models: [{ id: "gpt-4.1-mini", displayName: "GPT 4.1 Mini", maxOutputTokens: 0, contextWindow: 0 }],
      },
      {
        id: 2,
        name: "Anthropic",
        type: "anthropic",
        model: "claude-sonnet-4-6",
        models: [{ id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", maxOutputTokens: 0, contextWindow: 0 }],
      },
    ] as unknown as ai.AIProviderInfo[];
    useAIStore.setState({ providers });

    vi.mocked(GetCommandReviewState).mockResolvedValue(
      state({
        reviewers: [reviewer(BUILTIN_LLM_REVIEWER, { displayName: "Built-in AI" })],
        selected: BUILTIN_LLM_REVIEWER,
        active: BUILTIN_LLM_REVIEWER,
      })
    );
    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 5000,
      lastFailReason: "",
      lastFailAt: 0,
      providerId: 1,
      model: "legacy-removed-model",
      reasoningEffort: "low",
      defaultPermissionMode: "read_only",
    } as never);

    await renderSection();

    // 已保存但不在当前模型列表中的模型仍可见
    expect(screen.getByTestId("builtin-reviewer-model-select")).toHaveTextContent("legacy-removed-model");

    // 切换到 Anthropic 模型并选择 max 思考深度
    await user.click(screen.getByTestId("builtin-reviewer-model-select"));
    await user.click(await screen.findByRole("option", { name: /Claude Sonnet 4\.6/ }));

    await user.click(screen.getByTestId("builtin-reviewer-reasoning-select"));
    await user.click(await screen.findByRole("option", { name: "ai.reasoningEffortMax" }));

    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 5000,
      lastFailReason: "",
      lastFailAt: 0,
      providerId: 2,
      model: "claude-sonnet-4-6",
      reasoningEffort: "max",
      defaultPermissionMode: "read_only",
    } as never);

    await user.click(screen.getByTestId("builtin-reviewer-save"));

    expect(SaveBuiltinCommandReviewerConfig).toHaveBeenCalledWith(2, "claude-sonnet-4-6", "max");
    expect(notifySuccess).toHaveBeenCalledWith("commandReview.settings.builtinSaved");
  });

  it("测试内置 AI 审核器：有未保存修改时先保存再测试，无修改时直接测试并展示结果", async () => {
    const user = userEvent.setup();
    const providers = [
      {
        id: 1,
        name: "OpenAI",
        type: "openai",
        model: "gpt-4.1-mini",
        models: [{ id: "gpt-4.1-mini", maxOutputTokens: 0, contextWindow: 0 }],
      },
    ] as unknown as ai.AIProviderInfo[];
    useAIStore.setState({ providers });

    vi.mocked(GetCommandReviewState).mockResolvedValue(
      state({
        reviewers: [reviewer(BUILTIN_LLM_REVIEWER, { displayName: "Built-in AI" })],
        selected: BUILTIN_LLM_REVIEWER,
        active: BUILTIN_LLM_REVIEWER,
      })
    );
    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 5000,
      lastFailReason: "",
      lastFailAt: 0,
      providerId: 0,
      model: "",
      reasoningEffort: "none",
      defaultPermissionMode: "read_only",
    } as never);

    await renderSection();

    // 未修改时直接测试，不触发保存
    vi.mocked(TestCommandReviewer).mockResolvedValueOnce({ outcome: "pass", duration_ms: 85 } as never);
    await user.click(screen.getByTestId("builtin-reviewer-test"));
    expect(SaveBuiltinCommandReviewerConfig).not.toHaveBeenCalled();
    expect(TestCommandReviewer).toHaveBeenCalledWith(BUILTIN_LLM_REVIEWER);
    expect(screen.getByTestId("builtin-reviewer-test-result")).toHaveTextContent(
      "commandReview.settings.builtinTestPass"
    );

    // 修改草稿后点击测试：先保存再测试，测试 reject 结果
    await user.click(screen.getByTestId("builtin-reviewer-model-select"));
    await user.click(await screen.findByRole("option", { name: "gpt-4.1-mini" }));

    vi.mocked(GetCommandReviewSettings).mockResolvedValue({
      timeoutMs: 5000,
      lastFailReason: "",
      lastFailAt: 0,
      providerId: 1,
      model: "gpt-4.1-mini",
      reasoningEffort: "none",
      defaultPermissionMode: "read_only",
    } as never);
    vi.mocked(TestCommandReviewer).mockResolvedValueOnce({ outcome: "reject" } as never);

    await user.click(screen.getByTestId("builtin-reviewer-test"));
    expect(SaveBuiltinCommandReviewerConfig).toHaveBeenCalledWith(1, "gpt-4.1-mini", "none");
    expect(vi.mocked(SaveBuiltinCommandReviewerConfig).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(TestCommandReviewer).mock.invocationCallOrder[1]
    );
    expect(screen.getByTestId("builtin-reviewer-test-result")).toHaveTextContent(
      "commandReview.settings.builtinTestReject"
    );

    // 再次测试返回 fail 结果
    vi.mocked(TestCommandReviewer).mockResolvedValueOnce({ outcome: "fail", reason: "timeout" } as never);
    await user.click(screen.getByTestId("builtin-reviewer-test"));
    expect(screen.getByTestId("builtin-reviewer-test-result")).toHaveTextContent(
      "commandReview.settings.builtinTestFail"
    );
  });

  it("focusSection 为 command-review 时滚动定位并清除 focusSection", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    useSettingsUiStore.setState({ activeTab: "ai", focusSection: "command-review" });

    await renderSection();

    expect(scrollIntoView).toHaveBeenCalled();
    expect(useSettingsUiStore.getState().focusSection).toBeNull();
  });
});
