import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act, within } from "@testing-library/react";
import { ExtensionStore } from "../../../components/settings/ExtensionStore";
import { SettingsPage } from "../../../components/settings/SettingsPage";
import { Sidebar } from "../../../components/layout/Sidebar";
import { TooltipProvider } from "@opskat/ui";
import { ExtensionSection } from "../../../components/settings/ExtensionSection";
import { useExtensionUpdates } from "../../../components/settings/extensionUpdates";
import { useAutoBackupHealth } from "../../../components/settings/autoBackupHealth";
import { useStoreInstallState } from "../../../components/settings/useStoreInstalls";
import {
  InstallStoreExtension,
  ListInstalledExtensions,
  ListStore,
  RefreshStore,
} from "../../../../wailsjs/go/extension/Extension";
import { GetAutoBackupSettings, GetAutoBackupStatus } from "../../../../wailsjs/go/system/System";
import { EventsOff, EventsOn } from "../../../../wailsjs/runtime/runtime";
import { toast } from "sonner";

vi.mock("../../../lib/notify", () => ({ notifySuccess: vi.fn(), notifyCopied: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

// SettingsPage's other sections are not under test (and need their own backends).
vi.mock("../../../components/settings/ShortcutSettings", () => ({ ShortcutSettings: () => null }));
vi.mock("../../../components/settings/AISettingsSection", () => ({ AISettingsSection: () => null }));
vi.mock("../../../components/settings/CommandReviewSection", () => ({ CommandReviewSection: () => null }));
vi.mock("../../../components/settings/ImportSection", () => ({ ImportSection: () => null }));
vi.mock("../../../components/settings/BackupSection", () => ({ BackupSection: () => null }));
vi.mock("../../../components/settings/AppearanceSection", () => ({
  AppearanceSection: () => null,
  TerminalSection: () => null,
}));
vi.mock("../../../components/settings/ConnectionSection", () => ({ ConnectionSection: () => null }));
vi.mock("../../../components/settings/UpdateSection", () => ({ UpdateSection: () => null }));
vi.mock("../../../components/settings/SystemStatusSection", () => ({ SystemStatusSection: () => null }));
vi.mock("../../../components/settings/ExternalEditSection", () => ({ ExternalEditSection: () => null }));

const perms = {
  fs: { read: [], write: [] },
  credentials: "",
  kerberos: false,
  network: { http: [], allowPrivate: false, assetEndpoint: false, assetRoute: false },
};

const card = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  displayName: name.toUpperCase(),
  description: "",
  icon: "",
  version: "0.4.1",
  installedVersion: "0.1.0",
  action: "update",
  unavailable: null,
  permissions: perms,
  size: 2048,
  ...over,
});

const state = (...extensions: ReturnType<typeof card>[]) => ({
  updatedAt: Date.UTC(2026, 9, 5),
  verified: true,
  error: null,
  extensions,
  updates: extensions.filter((c) => c.action === "update"),
});

const installedExt = (name: string, version = "0.1.0") => ({
  name,
  version,
  icon: "",
  displayName: name,
  description: "",
  enabled: true,
  manifest: { name, version, permissions: {} },
});

const landed = (name: string) => ({ name, version: "0.4.1", canceled: false, error: null });

beforeEach(() => {
  vi.clearAllMocks();
  useExtensionUpdates.setState({ updates: {} });
  useAutoBackupHealth.getState().reset();
  useStoreInstallState.setState({ installs: {} });
  vi.mocked(ListInstalledExtensions).mockResolvedValue([installedExt("kafka"), installedExt("notebook")] as never);
  vi.mocked(ListStore).mockResolvedValue(state(card("kafka"), card("notebook", { action: "installed" })) as never);
  vi.mocked(GetAutoBackupSettings).mockResolvedValue({
    enabled: false,
    passwordSet: false,
    intervalMinutes: 30,
    keep: 10,
    targets: [],
    localDir: "",
  } as never);
  vi.mocked(GetAutoBackupStatus).mockResolvedValue({ running: false, targets: [] } as never);
});
afterEach(cleanup);

describe("installed list: update available", () => {
  it("offers the compatible newer version only on the extension that has one, and runs the store update", async () => {
    vi.mocked(InstallStoreExtension).mockResolvedValue(landed("kafka") as never);
    render(<ExtensionSection />);
    await screen.findByText("notebook");
    act(() =>
      useExtensionUpdates
        .getState()
        .setFromState(state(card("kafka"), card("notebook", { action: "installed" })) as never)
    );

    const buttons = screen.getAllByRole("button", { name: /extension\.store\.updateTo/ });
    expect(buttons).toHaveLength(1);

    vi.mocked(ListStore).mockResolvedValue(state(card("kafka", { action: "installed" })) as never);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(InstallStoreExtension).toHaveBeenCalledWith("kafka"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /extension\.store\.updateTo/ })).toBeNull());
    expect(useExtensionUpdates.getState().updates).toEqual({});
  });

  it("shows the failure under the extension and keeps the update offered", async () => {
    vi.mocked(InstallStoreExtension).mockResolvedValue({
      name: "kafka",
      version: "",
      canceled: false,
      error: { kind: "network", message: "dial tcp: timeout", expected: "", actual: "" },
    } as never);
    render(<ExtensionSection />);
    await screen.findByText("notebook");
    act(() => useExtensionUpdates.getState().setFromState(state(card("kafka")) as never));

    fireEvent.click(screen.getByRole("button", { name: /extension\.store\.updateTo/ }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("dial tcp: timeout")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /extension\.store\.retry/ })).toBeInTheDocument();
  });
});

describe("store installs are one set across the store page and the Installed list", () => {
  it("an update started on the store page stays in progress in the Installed list, not offered again", async () => {
    vi.mocked(InstallStoreExtension).mockReturnValue(new Promise(() => {}) as never);
    vi.mocked(RefreshStore).mockResolvedValue(state(card("kafka"), card("notebook", { action: "installed" })) as never);
    render(<ExtensionSection />);
    await screen.findByText("notebook");

    fireEvent.click(screen.getByTestId("ext-view-store"));
    const kafka = await screen.findByTestId("ext-store-card-kafka");
    fireEvent.click(within(kafka).getByRole("button", { name: /extension\.store\.updateTo/ }));
    await waitFor(() => expect(InstallStoreExtension).toHaveBeenCalledWith("kafka"));

    fireEvent.click(screen.getByTestId("ext-view-installed"));
    await screen.findByText("notebook");
    expect(screen.getByText("extension.store.progress.confirming")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /extension\.store\.updateTo/ })).toBeNull();
  });

  it("drops a failed update's retry once the update is no longer offered", async () => {
    vi.mocked(InstallStoreExtension).mockResolvedValue({
      name: "kafka",
      version: "",
      canceled: false,
      error: { kind: "network", message: "dial tcp: timeout", expected: "", actual: "" },
    } as never);
    render(<ExtensionSection />);
    await screen.findByText("notebook");
    act(() => useExtensionUpdates.getState().setFromState(state(card("kafka")) as never));
    fireEvent.click(screen.getByRole("button", { name: /extension\.store\.updateTo/ }));
    await screen.findByRole("alert");

    // Updated some other way (the store page, opsctl): nothing is offered any more.
    act(() => useExtensionUpdates.getState().setFromState(state(card("kafka", { action: "installed" })) as never));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /extension\.store\.retry/ })).toBeNull();
  });
});

function emit(event: string) {
  const call = vi.mocked(EventsOn).mock.calls.find((c) => c[0] === event);
  if (!call) throw new Error(`${event} handler not registered`);
  return act(async () => (call[1] as () => void)());
}

describe("settings extensions tab badge", () => {
  it("shows the number of updatable extensions and clears after a refresh finds none", async () => {
    vi.mocked(ListStore).mockResolvedValue(state(card("kafka"), card("es", { name: "es" })) as never);
    render(<SettingsPage />);
    const badge = await screen.findByText("extension.updatesAvailable");
    expect(badge).toHaveClass("sr-only");
    expect(
      within(screen.getByRole("navigation", { name: "settings.nav.label" })).getByRole("button", {
        name: /extension\.title/,
      })
    ).toHaveTextContent("2");

    vi.mocked(ListStore).mockResolvedValue(state(card("kafka", { action: "installed" })) as never);
    await emit("ext:store-refreshed");
    await waitFor(() => expect(screen.queryByText("extension.updatesAvailable")).toBeNull());
  });

  // The installed set also changes outside the store flow — a local ZIP / directory
  // install, an uninstall, `opsctl ext update`, the extension system finishing its
  // startup load — and the badge must follow it, not keep a stale count.
  it.each(["ext:reload", "ext:ready"])("re-reads the updates when the installed set changes (%s)", async (event) => {
    vi.mocked(ListStore).mockResolvedValue(state(card("kafka")) as never);
    const { unmount } = render(<SettingsPage />);
    await screen.findByText("extension.updatesAvailable");

    vi.mocked(ListStore).mockResolvedValue(state(card("kafka", { action: "installed" })) as never);
    await emit(event);
    await waitFor(() => expect(screen.queryByText("extension.updatesAvailable")).toBeNull());

    // Other subscribers (the extension bundle loader) listen to the same event:
    // unmounting must remove only this listener, never every listener by name.
    unmount();
    expect(EventsOff).not.toHaveBeenCalledWith(event);
  });

  // A failed refresh hides the store cards, but the last verified index still
  // offers the update (opsctl lists and installs it), so the badge stays.
  it("keeps the badge when the latest refresh failed but the verified index offers an update", async () => {
    vi.mocked(ListStore).mockResolvedValue({
      updatedAt: 0,
      verified: false,
      error: { kind: "fetch", message: "dial tcp: timeout" },
      extensions: [],
      updates: [card("kafka")],
    } as never);
    render(<SettingsPage />);
    expect(await screen.findByText("extension.updatesAvailable")).toBeInTheDocument();
  });

  it("drops a stale badge on mount when nothing can be updated any more", async () => {
    act(() => useExtensionUpdates.getState().setFromState(state(card("kafka")) as never));
    vi.mocked(ListStore).mockResolvedValue(state(card("kafka", { action: "installed" })) as never);
    render(<SettingsPage />);
    await waitFor(() => expect(ListStore).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("extension.updatesAvailable")).toBeNull());
  });
});

describe("store page feeds the updates", () => {
  it("a manual refresh that finds an update publishes it", async () => {
    vi.mocked(ListStore).mockResolvedValue(state(card("kafka", { action: "installed" })) as never);
    vi.mocked(RefreshStore).mockResolvedValue(state(card("kafka")) as never);
    render(<ExtensionStore onInstall={vi.fn()} onChangeMirror={vi.fn()} />);
    await waitFor(() => expect(Object.keys(useExtensionUpdates.getState().updates)).toEqual(["kafka"]));
  });
});

describe("auto-backup health badge and warning toast", () => {
  it("shows a destructive dot on the import/backup nav item and warns once on healthy -> error transition", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue({
      enabled: true,
      passwordSet: true,
      intervalMinutes: 30,
      keep: 10,
      targets: ["webdav"],
      localDir: "",
    } as never);
    vi.mocked(GetAutoBackupStatus).mockResolvedValue({
      running: false,
      lastCheckResult: "written",
      lastCheckErrorCode: "",
      targets: [{ id: "webdav", available: true, errorCode: "" }],
    } as never);

    render(<SettingsPage />);
    await waitFor(() => expect(useAutoBackupHealth.getState().initialized).toBe(true));
    expect(screen.queryByTestId("settings-autobackup-error-dot")).toBeNull();

    // Transition from healthy -> error: shows red dot and warns once
    vi.mocked(GetAutoBackupStatus).mockResolvedValue({
      running: false,
      lastCheckResult: "failed",
      lastCheckErrorCode: "",
      targets: [{ id: "webdav", available: true, errorCode: "failed" }],
    } as never);
    await emit("autobackup:status");
    expect(await screen.findByTestId("settings-autobackup-error-dot")).toBeInTheDocument();
    expect(toast.warning).toHaveBeenCalledTimes(1);

    // Repeated failure event must not spam toast.warning
    await emit("autobackup:status");
    expect(toast.warning).toHaveBeenCalledTimes(1);

    // Recovery clears the red dot
    vi.mocked(GetAutoBackupStatus).mockResolvedValue({
      running: false,
      lastCheckResult: "written",
      lastCheckErrorCode: "",
      targets: [{ id: "webdav", available: true, errorCode: "" }],
    } as never);
    await emit("autobackup:status");
    await waitFor(() => expect(screen.queryByTestId("settings-autobackup-error-dot")).toBeNull());
  });

  it("shows a destructive dot on the Sidebar settings rail button when auto-backup has errors", () => {
    useAutoBackupHealth.setState({
      initialized: true,
      hasError: true,
      failedTargets: ["webdav"],
      lastCheckErrorCode: "",
    });
    render(
      <TooltipProvider>
        <Sidebar activePage="home" onPageChange={vi.fn()} onHideSidebar={vi.fn()} />
      </TooltipProvider>
    );
    expect(screen.getByTestId("sidebar-autobackup-error-dot")).toBeInTheDocument();
  });
});
