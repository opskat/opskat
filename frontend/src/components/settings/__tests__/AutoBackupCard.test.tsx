import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { AutoBackupCard } from "../AutoBackupCard";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { system } from "../../../../wailsjs/go/models";
import {
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  RunAutoBackupNow,
  SaveAutoBackupSettings,
  SelectAutoBackupDirectory,
  StartGitHubDeviceFlow,
} from "../../../../wailsjs/go/system/System";
import { ClipboardSetText } from "../../../../wailsjs/runtime/runtime";
import { formatLocalDateTime } from "@/lib/formatDateTime";
import { toast } from "sonner";

const { notifyCopiedMock, notifySuccessMock } = vi.hoisted(() => ({
  notifyCopiedMock: vi.fn(),
  notifySuccessMock: vi.fn(),
}));
vi.mock("@/lib/notify", () => ({ notifyCopied: notifyCopiedMock, notifySuccess: notifySuccessMock }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const nowSec = Math.floor(Date.now() / 1000);

function settings(over: Partial<system.AutoBackupSettings> = {}) {
  return system.AutoBackupSettings.createFrom({
    enabled: true,
    passwordSet: true,
    intervalMinutes: 30,
    keep: 10,
    targets: ["webdav", "gist", "local"],
    localDir: "/Users/demo/Backups",
    ...over,
  });
}

function target(id: string, over: Partial<system.AutoBackupTargetStatus> = {}) {
  return system.AutoBackupTargetStatus.createFrom({
    id,
    available: true,
    phase: "",
    lastSuccessAt: 0,
    errorCode: "",
    errorDetail: "",
    lastErrorAt: 0,
    retryAt: 0,
    ...over,
  });
}

function status(targets: system.AutoBackupTargetStatus[], over: Partial<system.AutoBackupStatus> = {}) {
  return system.AutoBackupStatus.createFrom({
    running: false,
    lastCheckAt: nowSec - 180,
    lastCheckResult: "unchanged",
    lastCheckErrorCode: "",
    lastCheckErrorDetail: "",
    nextCheckAt: nowSec + 1800,
    targets,
    webdavUrl: "https://dav.example.com/opskat/",
    githubUser: "octocat",
    ...over,
  });
}

/** 卡片读的是 store：先像备份页 / App 那样读取一次再渲染。 */
async function renderCard() {
  await act(async () => {
    await useAutoBackupStore.getState().load();
    render(<AutoBackupCard />);
  });
}

describe("AutoBackupCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupStore.setState(useAutoBackupStore.getInitialState());
    useBackupDestinationsStore.setState(useBackupDestinationsStore.getInitialState());
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(status([target("webdav"), target("gist"), target("local")]));
  });

  it("shows only the title and switch while disabled", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings({ enabled: false, passwordSet: false }));
    await renderCard();
    expect(screen.getByText("autoBackup.title")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "autoBackup.enable" })).not.toBeChecked();
    expect(screen.queryByLabelText("autoBackup.password")).toBeNull();
    expect(screen.queryByText("autoBackup.save")).toBeNull();
  });

  it("shows the load failure with retry instead of an empty form", async () => {
    vi.mocked(GetAutoBackupSettings).mockRejectedValueOnce(new Error("cfg boom")).mockResolvedValueOnce(settings());
    await renderCard();
    expect(screen.getByRole("alert")).toHaveTextContent("cfg boom");
    await act(async () => {
      fireEvent.click(screen.getByTestId("async-state-retry"));
    });
    expect(screen.getByLabelText("autoBackup.password")).toBeInTheDocument();
  });

  it("validates inline and does not save without a password or a usable location", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(
      settings({ enabled: false, passwordSet: false, targets: [], localDir: "" })
    );
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      status([
        target("webdav", { available: false }),
        target("gist", { available: false }),
        target("local", { available: false }),
      ])
    );
    await renderCard();
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "autoBackup.enable" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /autoBackup.save/ }));
    });
    expect(screen.getByText("autoBackup.passwordRequired")).toBeInTheDocument();
    expect(screen.getByText("autoBackup.targetsRequired")).toBeInTheDocument();
    expect(SaveAutoBackupSettings).not.toHaveBeenCalled();
  });

  it("requires password confirmation to match and allows copying the entered password", async () => {
    vi.mocked(ClipboardSetText).mockResolvedValue(true);
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings({ passwordSet: false }));
    await renderCard();

    fireEvent.change(screen.getByLabelText("autoBackup.password"), { target: { value: "secret-123" } });
    fireEvent.change(screen.getByLabelText("autoBackup.passwordConfirm"), { target: { value: "secret-999" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /autoBackup.save/ }));
    });
    expect(screen.getByText("backup.passwordMismatch")).toBeInTheDocument();
    expect(SaveAutoBackupSettings).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId("auto-backup-copy-password"));
    });
    expect(ClipboardSetText).toHaveBeenCalledWith("secret-123");
    expect(notifyCopiedMock).toHaveBeenCalledWith("action.copied");
  });

  it("reports a failed password copy instead of claiming it was copied", async () => {
    vi.mocked(ClipboardSetText).mockResolvedValueOnce(false);
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings({ passwordSet: false }));
    await renderCard();

    fireEvent.change(screen.getByLabelText("autoBackup.password"), { target: { value: "secret-123" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("auto-backup-copy-password"));
    });

    expect(notifyCopiedMock).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("action.copyFailed");
  });

  it("disables unavailable locations and opens the WebDAV dialog / GitHub sign-in directly", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings());
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      status([target("webdav", { available: false }), target("gist", { available: false }), target("local")])
    );
    vi.mocked(StartGitHubDeviceFlow).mockReturnValue(new Promise(() => {}));
    await renderCard();

    const webdav = screen.getByTestId("auto-backup-target-webdav");
    expect(within(webdav).getByRole("checkbox")).toBeDisabled();
    fireEvent.click(screen.getByTestId("auto-backup-configure-webdav"));
    expect(useBackupDestinationsStore.getState().webdavDialogOpen).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByTestId("auto-backup-configure-gist"));
    });
    expect(StartGitHubDeviceFlow).toHaveBeenCalledOnce();
  });

  it("shows per-location status with full local timestamp, running, and failure with the raw error", async () => {
    const successUnix = nowSec - 720;
    const expectedTime = formatLocalDateTime(new Date(successUnix * 1000).toISOString());
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings());
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      status([
        target("webdav", {
          errorCode: "failed",
          errorDetail: "PUT opskat-backup-auto-x.encrypted.json: 507 Insufficient Storage",
          retryAt: nowSec + 120,
        }),
        target("gist", { phase: "running" }),
        target("local", { lastSuccessAt: successUnix }),
      ])
    );
    await renderCard();
    const webdav = screen.getByTestId("auto-backup-target-webdav");
    expect(within(webdav).getByText("autoBackup.status.failedRetry")).toBeInTheDocument();
    expect(within(webdav).getByText(/507 Insufficient Storage/)).toBeInTheDocument();
    expect(within(webdav).getByText("autoBackup.error.failed")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("auto-backup-target-gist")).getByText("autoBackup.status.running")
    ).toBeInTheDocument();
    expect(within(screen.getByTestId("auto-backup-target-local")).getByText(expectedTime)).toBeInTheDocument();
  });

  it("shows a known failure in the UI language with the raw detail kept verbatim", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings());
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      status(
        [
          target("webdav"),
          target("gist"),
          target("local", { errorCode: "folder_missing", errorDetail: "/Volumes/Backup", retryAt: nowSec + 60 }),
        ],
        { lastCheckResult: "failed", lastCheckErrorCode: "export_failed", lastCheckErrorDetail: "decrypt failed" }
      )
    );
    await renderCard();
    const local = screen.getByTestId("auto-backup-target-local");
    expect(within(local).getByText("autoBackup.error.folder_missing")).toBeInTheDocument();
    expect(within(local).getByText("/Volumes/Backup")).toBeInTheDocument();
    expect(screen.getByTestId("auto-backup-summary")).toHaveTextContent("autoBackup.summary.failedWithError");
  });

  it("submits the form after confirming password and blocks Back up now while there are unsaved changes", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings({ targets: ["webdav"], localDir: "" }));
    vi.mocked(SelectAutoBackupDirectory).mockResolvedValue("/Volumes/Sync/OpsKat");
    vi.mocked(SaveAutoBackupSettings).mockResolvedValue(undefined);
    await renderCard();

    const runNow = screen.getByRole("button", { name: /autoBackup.runNow/ });
    expect(runNow).not.toBeDisabled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /autoBackup.local.pick/ }));
    });
    fireEvent.change(screen.getByLabelText("autoBackup.password"), { target: { value: "new-pw" } });
    fireEvent.change(screen.getByLabelText("autoBackup.passwordConfirm"), { target: { value: "new-pw" } });
    expect(screen.getByRole("button", { name: /autoBackup.runNow/ })).toBeDisabled();
    expect(screen.getByText("autoBackup.unsavedHint")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /autoBackup.save/ }));
    });
    expect(SaveAutoBackupSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        password: "new-pw",
        intervalMinutes: 30,
        keep: 10,
        targets: ["webdav", "local"],
        localDir: "/Volumes/Sync/OpsKat",
      })
    );
  });

  it("surfaces the backend's reason when it rejects the settings, keeping the edits", async () => {
    const reason =
      "This WebDAV server doesn't support MOVE, which automatic backup needs (manual backup and restore still work).";
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings({ enabled: false, targets: ["webdav"], localDir: "" }));
    vi.mocked(SaveAutoBackupSettings).mockRejectedValue(reason);
    await renderCard();

    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "autoBackup.enable" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /autoBackup.save/ }));
    });

    expect(SaveAutoBackupSettings).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, targets: ["webdav"] })
    );
    expect(toast.error).toHaveBeenCalledWith(`autoBackup.saveFailed: ${reason}`);
    expect(notifySuccessMock).not.toHaveBeenCalled();
    expect(screen.getByRole("switch", { name: "autoBackup.enable" })).toBeChecked();
  });

  it("runs a backup now and refreshes the status", async () => {
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings());
    vi.mocked(RunAutoBackupNow).mockResolvedValue(undefined);
    await renderCard();
    const before = vi.mocked(GetAutoBackupStatus).mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /autoBackup.runNow/ }));
    });
    expect(RunAutoBackupNow).toHaveBeenCalledTimes(1);
    expect(vi.mocked(GetAutoBackupStatus).mock.calls.length).toBeGreaterThan(before);
  });
});
