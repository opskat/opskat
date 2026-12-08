import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AISettingsSection } from "@/components/settings/AISettingsSection";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { useAIStore } from "@/stores/aiStore";
import { DetectOpsctl } from "../../wailsjs/go/system/System";
import {
  DetectSkills,
  GetAppVersion,
  GetDataDir,
  GetOpsctlInstallDir,
  GetSkillPreview,
  UninstallSkill,
} from "../../wailsjs/go/system/System";
import { CreateAIProvider, ListAIProviders, UpdateAIProvider } from "../../wailsjs/go/ai/AI";
import { ai, system } from "../../wailsjs/go/models";
import { BrowserOpenURL } from "../../wailsjs/runtime/runtime";

describe("AISettingsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsUiStore.setState({ activeTab: "ai", focusSection: null });
    vi.mocked(ListAIProviders).mockResolvedValue([]);
    vi.mocked(CreateAIProvider).mockResolvedValue(
      ai.AIProviderInfo.createFrom({ id: 99, name: "Created", type: "openai" })
    );
    vi.mocked(UpdateAIProvider).mockResolvedValue(undefined);
    vi.mocked(DetectOpsctl).mockResolvedValue({
      installed: false,
      path: "",
      version: "",
      embedded: false,
    });
    vi.mocked(DetectSkills).mockResolvedValue(
      system.SkillInstallInfo.createFrom({
        universalPath: "C:/Users/test/.agents/skills/opsctl",
        universalInstalled: false,
        universalAgents: [],
        standalone: [],
      })
    );
    vi.mocked(GetOpsctlInstallDir).mockResolvedValue("");
    vi.mocked(GetDataDir).mockResolvedValue("");
    vi.mocked(GetAppVersion).mockResolvedValue("dev");
    vi.mocked(GetSkillPreview).mockResolvedValue("name: opsctl\ndescription: diagnostics");
  });

  it("displays uniform provider cards without active markers and shows model displayName summaries", async () => {
    vi.mocked(ListAIProviders).mockResolvedValue([
      ai.AIProviderInfo.createFrom({
        id: 1,
        name: "My Responses Gateway",
        type: "openai_responses",
        apiBase: "https://gateway.example.com/v1",
        apiKey: "sk-resp",
        model: "gpt-5",
        models: [
          { id: "gpt-5", displayName: "GPT-5 Flagship", maxOutputTokens: 32768, contextWindow: 400000 },
          { id: "o4-mini", displayName: "", maxOutputTokens: 16384, contextWindow: 200000 },
          { id: "gpt-4.1", displayName: "", maxOutputTokens: 16384, contextWindow: 1000000 },
          { id: "o3-mini", displayName: "", maxOutputTokens: 65536, contextWindow: 200000 },
        ],
        maxOutputTokens: 32768,
        contextWindow: 400000,
        isActive: true,
        extraHeaders: [],
      }),
      ai.AIProviderInfo.createFrom({
        id: 2,
        name: "Claude Direct",
        type: "anthropic",
        apiBase: "https://api.anthropic.com",
        apiKey: "sk-ant",
        model: "claude-sonnet-4-5",
        models: [
          {
            id: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            maxOutputTokens: 16000,
            contextWindow: 200000,
          },
        ],
        maxOutputTokens: 16000,
        contextWindow: 200000,
        isActive: false,
        extraHeaders: [],
      }),
    ]);

    render(<AISettingsSection />);

    const providersCard = screen.getByTestId("ai-providers-card");
    expect(await within(providersCard).findByText("My Responses Gateway")).toBeInTheDocument();
    expect(within(providersCard).getByText("settings.openaiResponses")).toBeInTheDocument();
    expect(within(providersCard).getByText("GPT-5 Flagship")).toBeInTheDocument();
    expect(within(providersCard).getByText("o4-mini")).toBeInTheDocument();
    expect(within(providersCard).getByText("gpt-4.1")).toBeInTheDocument();
    expect(within(providersCard).getByText("+1")).toBeInTheDocument();

    expect(within(providersCard).getByText("Claude Direct")).toBeInTheDocument();
    expect(within(providersCard).getByText("settings.anthropic")).toBeInTheDocument();
    expect(within(providersCard).getByText("Claude Sonnet 4.5")).toBeInTheDocument();

    // No default/active provider button, check icon, or active highlight border
    expect(within(providersCard).queryByRole("button", { name: "settings.setActive" })).not.toBeInTheDocument();
    expect(providersCard.querySelector(".border-primary")).toBeNull();
    expect(providersCard.querySelector(".lucide-check")).toBeNull();
  });

  describe("default model badge", () => {
    const providers = [
      ai.AIProviderInfo.createFrom({
        id: 1,
        name: "Gateway",
        type: "openai_responses",
        models: [
          { id: "gpt-6-luna", displayName: "", maxOutputTokens: 128000, contextWindow: 1050000 },
          { id: "gpt-5.6-luna", displayName: "Luna 5.6", maxOutputTokens: 128000, contextWindow: 400000 },
        ],
        extraHeaders: [],
      }),
      ai.AIProviderInfo.createFrom({
        id: 2,
        name: "Claude",
        type: "anthropic",
        models: [{ id: "claude-opus-5-5", displayName: "", maxOutputTokens: 128000, contextWindow: 1000000 }],
        extraHeaders: [],
      }),
    ];

    it("marks the provider and model a new conversation would use: the last selected one", async () => {
      vi.mocked(ListAIProviders).mockResolvedValue(providers);
      useAIStore.setState({ lastSelectedModel: { providerId: 1, model: "gpt-5.6-luna" } });

      render(<AISettingsSection />);

      const badge = await screen.findByTestId("ai-provider-default-badge");
      expect(badge).toHaveTextContent("settings.defaultModelBadge");
      expect(badge).toHaveTextContent("Luna 5.6");
      expect(screen.getAllByTestId("ai-provider-default-badge")).toHaveLength(1);
      const row = screen.getByText("Gateway").closest("div.rounded-md") as HTMLElement;
      expect(within(row).getByTestId("ai-provider-default-badge")).toBe(badge);
    });

    it("falls back to the first provider's first model when nothing valid was selected", async () => {
      vi.mocked(ListAIProviders).mockResolvedValue(providers);
      useAIStore.setState({ lastSelectedModel: { providerId: 2, model: "deleted-model" } });

      render(<AISettingsSection />);

      const badge = await screen.findByTestId("ai-provider-default-badge");
      expect(badge).toHaveTextContent("gpt-6-luna");
      const row = screen.getByText("Gateway").closest("div.rounded-md") as HTMLElement;
      expect(within(row).getByTestId("ai-provider-default-badge")).toBe(badge);
    });
  });

  it("scrolls AI providers card into view and clears focusSection when focusSection is ai-providers", async () => {
    render(<AISettingsSection />);

    const providersCard = screen.getByTestId("ai-providers-card");
    const scrollIntoView = vi.fn();
    providersCard.scrollIntoView = scrollIntoView;

    act(() => {
      useSettingsUiStore.getState().openSettingsSection("ai", "ai-providers");
    });

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" }));
    expect(useSettingsUiStore.getState().focusSection).toBeNull();
  });

  it("duplicates a provider by prefilling the add dialog and calling CreateAIProvider", async () => {
    const user = userEvent.setup();
    vi.mocked(ListAIProviders).mockResolvedValue([
      ai.AIProviderInfo.createFrom({
        id: 7,
        name: "Prod Gateway",
        type: "openai_responses",
        apiBase: "https://proxy.corp.internal/v1",
        apiKey: "sk-prod-secret",
        model: "gpt-5",
        models: [
          { id: "gpt-5", displayName: "GPT-5 Prod", maxOutputTokens: 32768, contextWindow: 400000 },
          { id: "o3-mini", displayName: "", maxOutputTokens: 16384, contextWindow: 200000 },
        ],
        maxOutputTokens: 32768,
        contextWindow: 400000,
        isActive: true,
        extraHeaders: [{ name: "X-Org", value: "ops" }],
      }),
    ]);

    render(<AISettingsSection />);

    await user.click(await screen.findByRole("button", { name: "settings.duplicateProvider" }));

    const dialog = screen.getByRole("dialog");
    // Opens as Add Provider dialog (not Edit)
    expect(within(dialog).getByRole("heading", { name: "settings.addProvider" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("settings.providerName")).toHaveValue(
      "Prod Gateway - settings.duplicateSuffix"
    );
    expect(within(dialog).getByLabelText("settings.apiBase")).toHaveValue("https://proxy.corp.internal/v1");
    expect(within(dialog).getByLabelText("settings.apiKey")).toHaveValue("sk-prod-secret");
    expect(within(dialog).getByText("GPT-5 Prod")).toBeInTheDocument();
    expect(within(dialog).getByText("o3-mini")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "action.save" }));

    await waitFor(() => expect(CreateAIProvider).toHaveBeenCalledTimes(1));
    expect(UpdateAIProvider).not.toHaveBeenCalled();
    expect(vi.mocked(CreateAIProvider).mock.calls[0][0]).toMatchObject({
      name: "Prod Gateway - settings.duplicateSuffix",
      type: "openai_responses",
      apiBase: "https://proxy.corp.internal/v1",
      apiKey: "sk-prod-secret",
      model: "gpt-5",
      models: [
        { id: "gpt-5", displayName: "GPT-5 Prod", maxOutputTokens: 32768, contextWindow: 400000 },
        { id: "o3-mini", maxOutputTokens: 16384, contextWindow: 200000 },
      ],
      maxOutputTokens: 32768,
      contextWindow: 400000,
      reasoningEnabled: false,
      reasoningEffort: "none",
      extraHeaders: [{ name: "X-Org", value: "ops" }],
    });
  });

  it("opens the GitHub Releases page for manual opsctl CLI install", async () => {
    render(<AISettingsSection />);

    await userEvent.click(await screen.findByRole("button", { name: /GitHub Releases/i }));

    expect(BrowserOpenURL).toHaveBeenCalledWith("https://github.com/opskat/opskat/releases");
  });

  it("allows users to select the rendered CLI paths and skill preview", async () => {
    vi.mocked(DetectOpsctl).mockResolvedValue({
      installed: true,
      path: "/usr/local/bin/opsctl",
      version: "v1.2.3",
      embedded: false,
    });
    vi.mocked(GetDataDir).mockResolvedValue("/var/lib/opskat");
    render(<AISettingsSection />);

    expect(await screen.findByText("/usr/local/bin/opsctl")).toHaveClass("select-text");
    expect(await screen.findByText("/var/lib/opskat")).toHaveClass("select-text");
    await userEvent.click(screen.getByRole("button", { name: "integration.skillPreview" }));
    expect(await screen.findByText(/description: diagnostics/)).toHaveClass("select-text");
  });

  it("marks the skill card installed when only a standalone target is installed", async () => {
    vi.mocked(DetectSkills).mockResolvedValue(
      system.SkillInstallInfo.createFrom({
        universalPath: "C:/Users/test/.agents/skills/opsctl",
        universalInstalled: false,
        universalAgents: [],
        standalone: [
          {
            key: "claude-code",
            name: "Claude Code",
            installed: true,
            path: "C:/Users/test/.claude/plugins/marketplaces/opskat/opsctl",
          },
        ],
      })
    );

    render(<AISettingsSection />);

    expect(await screen.findByText("integration.skillInstalled")).toBeTruthy();
  });

  it("uninstalls a single standalone AI plugin target", async () => {
    const base = {
      universalPath: "C:/Users/test/.agents/skills/opsctl",
      universalInstalled: false,
      universalAgents: [] as system.SkillAgent[],
      standalone: [] as system.SkillTarget[],
    };
    vi.mocked(DetectSkills)
      .mockResolvedValueOnce(
        system.SkillInstallInfo.createFrom({
          ...base,
          standalone: [
            {
              key: "claude-code",
              name: "Claude Code",
              installed: true,
              path: "C:/Users/test/.claude/plugins/marketplaces/opskat/opsctl",
            },
          ],
        })
      )
      .mockResolvedValueOnce(system.SkillInstallInfo.createFrom({ ...base, standalone: [] }));

    render(<AISettingsSection />);

    expect(await screen.findByText("Claude Code")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "integration.skillUninstall" }));
    await userEvent.click(screen.getAllByRole("button", { name: "integration.skillUninstall" }).at(-1)!);

    await waitFor(() => expect(UninstallSkill).toHaveBeenCalledWith("claude-code"));
    await waitFor(() => expect(DetectSkills).toHaveBeenCalledTimes(2));
  });
});
