import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AIProviderForm, type AIProviderFormProps } from "@/components/ai/AIProviderForm";
import { AISetupWizard } from "@/components/ai/AISetupWizard";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { useTabStore } from "@/stores/tabStore";
import { FetchAIModels, GetModelDefaults, TestAIProviderConnection } from "../../wailsjs/go/ai/AI";
import { ai } from "../../wailsjs/go/models";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/lib/notify", () => ({
  notifySuccess: vi.fn(),
  notifyCopied: vi.fn(),
}));

// spec Decision 7（AI Provider DTO/form 测试行）：表单只有 apiKey，默认视觉隐藏，
// 眼睛展示/隐藏同一原值，fetch/save 均使用该原值；不生成 masked 副本、不意外清空。
const ORIGINAL_KEY = "sk-abc1234567890secretXYZ";

const baseInitial = {
  name: "test",
  type: "openai",
  apiBase: "https://api.openai.com/v1",
  apiKey: ORIGINAL_KEY,
  model: "gpt-4o",
  maxOutputTokens: 0,
  contextWindow: 0,
  reasoningEffort: "none" as const,
};

function renderForm(props: Partial<AIProviderFormProps> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<AIProviderForm initialValues={baseInitial} onSave={onSave} showTypeSelector={false} {...props} />);
  return { onSave };
}

describe("AIProviderForm apiKey", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(FetchAIModels).mockResolvedValue([]);
    vi.mocked(GetModelDefaults).mockResolvedValue(null as unknown as ai.AIModelInfo);
    vi.mocked(TestAIProviderConnection).mockResolvedValue(undefined);
  });

  it("编辑默认隐藏：type=password 且保留返回的原始 apiKey", () => {
    renderForm();
    const input = screen.getByLabelText("settings.apiKey") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.value).toBe(ORIGINAL_KEY);
  });

  it("眼睛切换显示/隐藏同一原值，不生成 masked 副本也不清空", async () => {
    const user = userEvent.setup();
    renderForm();
    const input = screen.getByLabelText("settings.apiKey") as HTMLInputElement;

    await user.click(screen.getByRole("button", { name: "action.showSecret" }));
    expect(input.type).toBe("text");
    expect(input.value).toBe(ORIGINAL_KEY);

    await user.click(screen.getByRole("button", { name: "action.hideSecret" }));
    expect(input.type).toBe("password");
    expect(input.value).toBe(ORIGINAL_KEY);
  });

  it("fetch 模型使用当前表单持有的同一原始值", async () => {
    const user = userEvent.setup();
    vi.mocked(FetchAIModels).mockResolvedValue([
      ai.AIModelInfo.createFrom({ id: "gpt-4o", displayName: "", maxOutputTokens: 100, contextWindow: 200 }),
    ]);
    renderForm();
    await user.click(screen.getByRole("button", { name: "settings.fetchModels" }));
    await waitFor(() => expect(FetchAIModels).toHaveBeenCalledTimes(1));
    expect(vi.mocked(FetchAIModels).mock.calls[0][0]).toMatchObject({
      type: "openai",
      apiBase: "https://api.openai.com/v1",
      apiKey: ORIGINAL_KEY,
    });
  });

  it("save 把同一原始 apiKey 传给 onSave，且思考深度由使用处控制（表单提交关闭态）", async () => {
    const user = userEvent.setup();
    const { onSave } = renderForm();
    expect(screen.queryByText("settings.reasoningEffort")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      apiKey: ORIGINAL_KEY,
      model: "gpt-4o",
      models: [{ id: "gpt-4o", maxOutputTokens: 0, contextWindow: 0 }],
      reasoningEnabled: false,
      reasoningEffort: "none",
    });
  });
});

describe("AIProviderForm 三协议选择与每模型独立配置", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(FetchAIModels).mockResolvedValue([]);
    vi.mocked(GetModelDefaults).mockResolvedValue(null as unknown as ai.AIModelInfo);
    vi.mocked(TestAIProviderConnection).mockResolvedValue(undefined);
  });

  it("协议下拉展示全部三项协议并随切换更新提交类型与默认 API Base 提示", async () => {
    const user = userEvent.setup();
    const { onSave } = renderForm({
      showTypeSelector: true,
      initialValues: { ...baseInitial, apiBase: "" },
    });

    const trigger = screen.getByRole("combobox", { name: "settings.providerType" });
    await user.click(trigger);

    expect(screen.getByRole("option", { name: "settings.openai" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "settings.openaiResponses" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "settings.anthropic" })).toBeInTheDocument();

    await user.click(screen.getByRole("option", { name: "settings.openaiResponses" }));
    expect(screen.getByLabelText("settings.apiBase")).toHaveAttribute("placeholder", "https://api.openai.com/v1");

    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].type).toBe("openai_responses");

    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "settings.anthropic" }));
    expect(screen.getByLabelText("settings.apiBase")).toHaveAttribute("placeholder", "https://api.anthropic.com");
  });

  it("只在 API 地址留空时提示将使用默认地址", async () => {
    const user = userEvent.setup();
    renderForm({ initialValues: { ...baseInitial, apiBase: "" } });

    expect(screen.getByText("settings.defaultApiBase")).toBeInTheDocument();

    await user.type(screen.getByLabelText("settings.apiBase"), "https://relay.example.com/v1");
    expect(screen.queryByText("settings.defaultApiBase")).not.toBeInTheDocument();

    await user.clear(screen.getByLabelText("settings.apiBase"));
    expect(screen.getByText("settings.defaultApiBase")).toBeInTheDocument();
  });

  it("不再展示默认模型星标/徽章与全局 token 输入框", () => {
    renderForm();

    expect(screen.queryByRole("button", { name: /settings\.setDefaultModel/ })).not.toBeInTheDocument();
    expect(screen.queryByText("settings.defaultModelBadge")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("settings.contextWindow")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("settings.maxOutputTokens")).not.toBeInTheDocument();
  });

  it("添加多个模型各自带入默认值，并可分别展开编辑显示名称、请求名称、上下文窗口与最大输出", async () => {
    const user = userEvent.setup();
    vi.mocked(GetModelDefaults).mockImplementation(async (id: string) => {
      if (id === "gpt-4.1") {
        return ai.AIModelInfo.createFrom({ id, displayName: "", maxOutputTokens: 16384, contextWindow: 1000000 });
      }
      return ai.AIModelInfo.createFrom({ id, displayName: "", maxOutputTokens: 16384, contextWindow: 128000 });
    });

    const { onSave } = renderForm({
      initialValues: { ...baseInitial, model: "", models: [] },
    });

    const modelInput = screen.getByPlaceholderText("settings.addModelPlaceholder");
    await user.type(modelInput, "gpt-4.1{Enter}");
    await user.type(modelInput, "custom-llm");
    await user.click(screen.getByRole("button", { name: "settings.addModel" }));

    expect(await screen.findByText("1M / 16K")).toBeInTheDocument();
    expect(await screen.findByText("128K / 16K")).toBeInTheDocument();
    expect(screen.queryByText("settings.defaultModelBadge")).not.toBeInTheDocument();

    // 展开第一个模型并修改显示名称、上下文窗口与最大输出
    await user.click(screen.getByRole("button", { name: "settings.modelParams gpt-4.1" }));
    const displayNameInput = screen.getByLabelText("settings.modelDisplayName");
    const ctxInput = screen.getByLabelText("settings.contextWindow");
    const maxOutInput = screen.getByLabelText("settings.maxOutputTokens");

    await user.type(displayNameInput, "GPT 4.1");
    await user.clear(ctxInput);
    await user.type(ctxInput, "500000");
    await user.clear(maxOutInput);
    await user.type(maxOutInput, "32768");

    expect(screen.getByText("GPT 4.1")).toBeInTheDocument();
    expect(screen.getByText("gpt-4.1")).toBeInTheDocument();
    expect(screen.getByText("500K / 32K")).toBeInTheDocument();

    // 折叠第一个，展开第二个模型并独立修改请求名称、上下文窗口与最大输出
    await user.click(screen.getByRole("button", { name: "settings.modelParams gpt-4.1" }));
    await user.click(screen.getByRole("button", { name: "settings.modelParams custom-llm" }));
    const reqInput2 = screen.getByLabelText("settings.modelRequestName");
    const ctxInput2 = screen.getByLabelText("settings.contextWindow");
    const maxOutInput2 = screen.getByLabelText("settings.maxOutputTokens");

    await user.clear(reqInput2);
    await user.type(reqInput2, "custom-llm-v2");
    await user.clear(ctxInput2);
    await user.type(ctxInput2, "256000");
    await user.clear(maxOutInput2);
    await user.type(maxOutInput2, "8192");

    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      model: "gpt-4.1",
      maxOutputTokens: 32768,
      contextWindow: 500000,
      models: [
        { id: "gpt-4.1", displayName: "GPT 4.1", maxOutputTokens: 32768, contextWindow: 500000 },
        { id: "custom-llm-v2", maxOutputTokens: 8192, contextWindow: 256000 },
      ],
    });

    // 移除第一个模型，兼容字段自动回填剩余首个模型的参数
    await user.click(screen.getByRole("button", { name: "action.delete gpt-4.1" }));
    expect(screen.queryByText("GPT 4.1")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1][0]).toMatchObject({
      model: "custom-llm-v2",
      maxOutputTokens: 8192,
      contextWindow: 256000,
      models: [{ id: "custom-llm-v2", maxOutputTokens: 8192, contextWindow: 256000 }],
    });
  });

  it("编辑请求名称为空或与其他模型重复时阻止保存与测试连接", async () => {
    const user = userEvent.setup();
    renderForm({
      initialValues: {
        ...baseInitial,
        model: "gpt-4.1",
        models: [
          { id: "gpt-4.1", maxOutputTokens: 16384, contextWindow: 1000000 },
          { id: "o3-mini", maxOutputTokens: 65536, contextWindow: 200000 },
        ],
      },
    });

    await user.click(screen.getByRole("button", { name: "settings.modelParams o3-mini" }));
    const reqInput = screen.getByLabelText("settings.modelRequestName");

    await user.clear(reqInput);
    expect(reqInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "action.save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "settings.testConnection" })).toBeDisabled();

    await user.type(reqInput, "gpt-4.1");
    expect(reqInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "action.save" })).toBeDisabled();

    await user.type(reqInput, "-mini");
    expect(reqInput).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("button", { name: "action.save" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "settings.testConnection" })).toBeEnabled();
  });

  it("兼容单模型老交互：直接输入模型不按回车保存时自动并入并拉取默认值", async () => {
    const user = userEvent.setup();
    vi.mocked(GetModelDefaults).mockResolvedValue(
      ai.AIModelInfo.createFrom({ id: "gpt-5", displayName: "", maxOutputTokens: 128000, contextWindow: 400000 })
    );
    const { onSave } = renderForm({
      initialValues: { ...baseInitial, model: "", models: [] },
    });

    await user.type(screen.getByPlaceholderText("settings.addModelPlaceholder"), "gpt-5");
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      model: "gpt-5",
      maxOutputTokens: 128000,
      contextWindow: 400000,
      models: [{ id: "gpt-5", maxOutputTokens: 128000, contextWindow: 400000 }],
    });
  });

  it("从拉取的模型列表中展示 displayName 与 id（相同时不重复）并连续勾选添加保留参数", async () => {
    const user = userEvent.setup();
    vi.mocked(FetchAIModels).mockResolvedValue([
      ai.AIModelInfo.createFrom({
        id: "claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        maxOutputTokens: 64000,
        contextWindow: 1000000,
      }),
      ai.AIModelInfo.createFrom({
        id: "gpt-4.1",
        displayName: "gpt-4.1",
        maxOutputTokens: 16384,
        contextWindow: 1000000,
      }),
    ]);
    const { onSave } = renderForm({
      initialValues: { ...baseInitial, model: "", models: [] },
    });

    await user.click(screen.getByRole("button", { name: "settings.fetchModels" }));
    const claudeBtn = await screen.findByRole("button", { name: /Claude Sonnet 4\.5.*claude-sonnet-4-5/ });
    const gptBtn = screen.getByRole("button", { name: "gpt-4.1" });
    expect(gptBtn).toHaveTextContent(/^gpt-4\.1$/);

    await user.click(claudeBtn);
    await user.click(gptBtn);

    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      model: "claude-sonnet-4-5",
      maxOutputTokens: 64000,
      contextWindow: 1000000,
      models: [
        {
          id: "claude-sonnet-4-5",
          displayName: "Claude Sonnet 4.5",
          maxOutputTokens: 64000,
          contextWindow: 1000000,
        },
        { id: "gpt-4.1", maxOutputTokens: 16384, contextWindow: 1000000 },
      ],
    });
  });
});

describe("AIProviderForm 测试连接", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(FetchAIModels).mockResolvedValue([]);
    vi.mocked(GetModelDefaults).mockResolvedValue(null as unknown as ai.AIModelInfo);
    vi.mocked(TestAIProviderConnection).mockResolvedValue(undefined);
  });

  it("缺少模型时提示 settings.testConnectionNeedModel 且不调用后端", async () => {
    const user = userEvent.setup();
    renderForm({ initialValues: { ...baseInitial, model: "", models: [] } });

    await user.click(screen.getByRole("button", { name: "settings.testConnection" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("settings.testConnectionNeedModel"));
    expect(TestAIProviderConnection).not.toHaveBeenCalled();
  });

  it("测试连接成功时调用 TestAIProviderConnection 并通过 notifySuccess 提示", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "settings.testConnection" }));

    await waitFor(() => expect(TestAIProviderConnection).toHaveBeenCalledTimes(1));
    expect(vi.mocked(TestAIProviderConnection).mock.calls[0][0]).toMatchObject({
      type: "openai",
      apiBase: "https://api.openai.com/v1",
      apiKey: ORIGINAL_KEY,
      model: "gpt-4o",
      reasoningEnabled: false,
      reasoningEffort: "none",
    });
    expect(notifySuccess).toHaveBeenCalledWith("settings.testConnectionSuccess");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("测试连接支持未按回车直接输入的模型", async () => {
    const user = userEvent.setup();
    vi.mocked(GetModelDefaults).mockResolvedValue(
      ai.AIModelInfo.createFrom({ id: "o4-mini", displayName: "", maxOutputTokens: 100000, contextWindow: 200000 })
    );
    renderForm({ initialValues: { ...baseInitial, model: "", models: [] } });

    await user.type(screen.getByPlaceholderText("settings.addModelPlaceholder"), "o4-mini");
    await user.click(screen.getByRole("button", { name: "settings.testConnection" }));

    await waitFor(() => expect(TestAIProviderConnection).toHaveBeenCalledTimes(1));
    expect(vi.mocked(TestAIProviderConnection).mock.calls[0][0]).toMatchObject({
      model: "o4-mini",
      maxOutputTokens: 100000,
      contextWindow: 200000,
    });
  });

  it("测试连接失败时通过 toast.error 展示错误且不调用 notifySuccess", async () => {
    const user = userEvent.setup();
    vi.mocked(TestAIProviderConnection).mockRejectedValue(new Error("401 unauthorized"));
    renderForm();

    await user.click(screen.getByRole("button", { name: "settings.testConnection" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("settings.testConnectionFailed: 401 unauthorized"));
    expect(notifySuccess).not.toHaveBeenCalled();
  });

  it("测试连接进行中显示 loading 态并禁用重复点击", async () => {
    const user = userEvent.setup();
    let resolveTest!: () => void;
    vi.mocked(TestAIProviderConnection).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTest = resolve;
        })
    );
    renderForm();

    await user.click(screen.getByRole("button", { name: "settings.testConnection" }));

    const testingBtn = await screen.findByRole("button", { name: "settings.testingConnection" });
    expect(testingBtn).toBeDisabled();
    expect(screen.getByRole("button", { name: "action.save" })).toBeDisabled();

    resolveTest();
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith("settings.testConnectionSuccess"));
    expect(screen.getByRole("button", { name: "settings.testConnection" })).toBeEnabled();
  });
});

describe("AISetupWizard", () => {
  beforeEach(() => {
    useTabStore.setState({ tabs: [], activeTabId: null });
    useSettingsUiStore.setState({ activeTab: "about", focusSection: null });
  });

  it("展示三张 API 协议卡片并支持选中 OpenAI Responses 展开表单", async () => {
    const user = userEvent.setup();
    render(<AISetupWizard />);

    expect(screen.getByText("settings.openai")).toBeInTheDocument();
    expect(screen.getByText("settings.openaiResponses")).toBeInTheDocument();
    expect(screen.getByText("setup.openaiResponsesDesc")).toBeInTheDocument();
    expect(screen.getByText("settings.anthropic")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /settings\.openaiResponses/ }));
    expect(screen.getByRole("button", { name: "setup.complete" })).toBeInTheDocument();
    expect(screen.getByLabelText("settings.providerName")).toHaveValue("settings.openaiResponses");
  });

  it("点击前往设置时复用 openSettingsTab 打开设置页并切到 AI 分区", async () => {
    const user = userEvent.setup();
    render(<AISetupWizard />);

    await user.click(screen.getByRole("button", { name: "setup.goToSettings" }));

    expect(useTabStore.getState().activeTabId).toBe("settings");
    expect(useSettingsUiStore.getState().activeTab).toBe("ai");
  });
});

describe("AIProviderForm 自定义请求头", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(FetchAIModels).mockResolvedValue([]);
    vi.mocked(GetModelDefaults).mockResolvedValue(null as unknown as ai.AIModelInfo);
    vi.mocked(TestAIProviderConnection).mockResolvedValue(undefined);
  });

  function renderWithHeaders(extraHeaders: { name: string; value: string }[]) {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <AIProviderForm initialValues={{ ...baseInitial, extraHeaders }} onSave={onSave} showTypeSelector={false} />
    );
    return { onSave };
  }

  it("未配置时折叠且不显示计数", () => {
    renderWithHeaders([]);
    const toggle = screen.getByRole("button", { name: /settings.extraHeaders/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("settings.extraHeaderName")).not.toBeInTheDocument();
  });

  it("折叠态显示已配置条目数", () => {
    renderWithHeaders([
      { name: "x-opencode-session", value: "{{session}}" },
      { name: "X-Trace", value: "t-9" },
    ]);
    expect(screen.getByTestId("extra-headers-count")).toHaveTextContent("2");
  });

  it("展开后能改值并随保存一起提交", async () => {
    const user = userEvent.setup();
    const { onSave } = renderWithHeaders([{ name: "x-opencode-session", value: "" }]);

    await user.click(screen.getByRole("button", { name: /settings.extraHeaders/ }));
    // userEvent.type 把 "{{" 当转义序列，占位符用 paste 原样送进去
    await user.click(screen.getByLabelText("settings.extraHeaderValue"));
    await user.paste("{{session}}");
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].extraHeaders).toEqual([{ name: "x-opencode-session", value: "{{session}}" }]);
  });

  it("添加与删除行", async () => {
    const user = userEvent.setup();
    const { onSave } = renderWithHeaders([{ name: "X-Keep", value: "1" }]);

    await user.click(screen.getByRole("button", { name: /settings.extraHeaders/ }));
    await user.click(screen.getByRole("button", { name: "settings.extraHeaderAdd" }));
    expect(screen.getAllByLabelText("settings.extraHeaderName")).toHaveLength(2);

    await user.click(screen.getAllByRole("button", { name: "settings.extraHeaderRemove" })[0]);
    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].extraHeaders).toEqual([]);
  });

  it("重名（大小写不敏感）禁用保存，只标后出现的那条", async () => {
    const user = userEvent.setup();
    renderWithHeaders([
      { name: "x-opencode-session", value: "a" },
      { name: "X-Opencode-Session", value: "b" },
    ]);
    await user.click(screen.getByRole("button", { name: /settings.extraHeaders/ }));

    expect(screen.getByRole("button", { name: "action.save" })).toBeDisabled();
    expect(screen.getAllByText("settings.extraHeaderDuplicate")).toHaveLength(1);
  });

  it("OpsKat 自己设置的头禁用保存", async () => {
    const user = userEvent.setup();
    renderWithHeaders([{ name: "Authorization", value: "Bearer x" }]);
    await user.click(screen.getByRole("button", { name: /settings.extraHeaders/ }));

    expect(screen.getByRole("button", { name: "action.save" })).toBeDisabled();
    expect(screen.getByText(/settings.extraHeaderReserved/)).toBeInTheDocument();
  });

  it("名称为空的条目不计入计数也不阻塞保存", async () => {
    const user = userEvent.setup();
    const { onSave } = renderWithHeaders([{ name: "", value: "" }]);
    expect(screen.queryByTestId("extra-headers-count")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "action.save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });
});
