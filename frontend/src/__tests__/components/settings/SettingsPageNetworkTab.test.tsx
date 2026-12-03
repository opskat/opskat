import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@opskat/ui";
import { SettingsPage } from "../../../components/settings/SettingsPage";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { system } from "../../../../wailsjs/go/models";
import { useSettingsUiStore, type SettingsTab } from "@/stores/settingsUiStore";
import {
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  GetAvailableMirrors,
  GetDownloadMirror,
  GetGitHubToken,
  GetNetworkProxySettings,
  GetWebDAVConfig,
  ListImportSources,
} from "../../../../wailsjs/go/system/System";
import { EventsOn } from "../../../../wailsjs/runtime/runtime";

vi.mock("@/components/settings/AISettingsSection", () => ({ AISettingsSection: () => null }));
vi.mock("@/components/settings/ExtensionSection", () => ({ ExtensionSection: () => null }));

function renderPage(tab: SettingsTab) {
  vi.mocked(EventsOn).mockReturnValue(vi.fn());
  vi.mocked(GetNetworkProxySettings).mockResolvedValue({
    mode: "env",
    type: "http",
    host: "",
    port: 0,
    username: "",
    passwordSet: false,
    noProxy: "",
    envVars: [],
  } as never);
  vi.mocked(GetAutoBackupSettings).mockResolvedValue({
    enabled: false,
    passwordSet: false,
    intervalMinutes: 30,
    keep: 10,
    targets: [],
    localDir: "",
  } as never);
  vi.mocked(GetAutoBackupStatus).mockResolvedValue({ running: false, targets: [] } as never);
  vi.mocked(GetWebDAVConfig).mockResolvedValue(new system.WebDAVStoredConfig({ url: "", authType: "" }));
  vi.mocked(GetGitHubToken).mockResolvedValue("");
  vi.mocked(ListImportSources).mockResolvedValue([]);
  useSettingsUiStore.setState({ activeTab: tab });
  render(
    <TooltipProvider>
      <SettingsPage />
    </TooltipProvider>
  );
  return within(screen.getByRole("navigation", { name: "settings.nav.label" }));
}

describe("SettingsPage grouped navigation", () => {
  beforeEach(() => {
    useAutoBackupStore.setState(useAutoBackupStore.getInitialState());
  });
  it("marks the import/backup nav item when automatic backup has errors", () => {
    useAutoBackupStore.setState({
      settings: system.AutoBackupSettings.createFrom({ enabled: true, targets: ["webdav"] }),
      status: system.AutoBackupStatus.createFrom({ targets: [{ id: "webdav", available: true, errorCode: "failed" }] }),
    });
    renderPage("terminal");
    expect(screen.getByTestId("settings-autobackup-error-dot")).toBeInTheDocument();
  });

  it("lists five groups with the network item between terminal and external edit", () => {
    const nav = renderPage("terminal");
    expect(nav.getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual([
      "settings.group.general",
      "settings.group.connection",
      "settings.group.ai",
      "settings.group.data",
      "settings.group.about",
    ]);
    const names = nav.getAllByRole("button").map((b) => b.textContent);
    const network = names.indexOf("settings.nav.network");
    expect(network).toBe(names.indexOf("terminal.title") + 1);
    expect(names[network + 1]).toBe("externalEdit.settings.tab");
  });

  it("opens the proxy card from the network item", async () => {
    const nav = renderPage("terminal");
    await userEvent.setup().click(nav.getByRole("button", { name: "settings.nav.network" }));
    expect(await screen.findByText("network.proxy.mode")).toBeInTheDocument();
    expect(nav.getByRole("button", { name: "settings.nav.network" })).toHaveAttribute("aria-current", "page");
  });

  it("marks the item that owns a legacy tab id as current", () => {
    const nav = renderPage("backup");
    expect(nav.getByRole("button", { name: "settings.nav.importBackup" })).toHaveAttribute("aria-current", "page");
  });

  it("lists update, system status and debugging/logs under about", () => {
    const nav = renderPage("about");
    const about = nav.getByRole("group", { name: "settings.group.about" });
    expect(
      within(about)
        .getAllByRole("button")
        .map((b) => b.textContent)
    ).toEqual(["settings.nav.update", "systemStatus.title", "settings.nav.debugLogs"]);
    expect(
      nav
        .getAllByRole("button")
        .map((b) => b.textContent)
        .slice(0, 1)
    ).toEqual(["settings.nav.appearance"]);
  });

  it("moves debug mode, bug report and logs folder out of the update item into debugging/logs", async () => {
    vi.mocked(GetDownloadMirror).mockResolvedValue("");
    vi.mocked(GetAvailableMirrors).mockResolvedValue([]);
    const nav = renderPage("about");
    expect(screen.queryByText("appUpdate.debugMode")).toBeNull();
    expect(screen.queryByRole("button", { name: "appUpdate.openLogsDir" })).toBeNull();
    await userEvent.setup().click(nav.getByRole("button", { name: "settings.nav.debugLogs" }));
    expect(screen.getByText("appUpdate.debugMode")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "appUpdate.openLogsDir" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "appUpdate.reportBug" })).toBeInTheDocument();
  });

  it("separates backup and third-party import into line tabs, defaulting nav clicks to backup while honoring deep links", async () => {
    const user = userEvent.setup();
    const nav = renderPage("terminal");

    // Clicking import/backup nav from another section defaults to "backup"
    await user.click(nav.getByTestId("settings-nav-import"));
    expect(useSettingsUiStore.getState().activeTab).toBe("backup");
    expect(screen.getByTestId("settings-tab-backup")).toHaveAttribute("data-state", "active");
    expect(screen.getByTestId("backup-destinations-card")).toBeInTheDocument();

    // Switching to "import" tab shows unified ImportSection and clicking nav again preserves "import"
    await user.click(screen.getByTestId("settings-tab-import"));
    expect(useSettingsUiStore.getState().activeTab).toBe("import");
    expect(await screen.findByTestId("import-section-card")).toBeInTheDocument();

    await user.click(nav.getByTestId("settings-nav-import"));
    expect(useSettingsUiStore.getState().activeTab).toBe("import");
  });
});
