import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { BackupSection } from "@/components/settings/BackupSection";
import { backup_svc, system } from "../../wailsjs/go/models";
import {
  CancelGitHubAuth,
  ClearGitHubToken,
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  GetGitHubToken,
  GetGitHubUser,
  GetStoredGitHubUser,
  GetWebDAVConfig,
  ListBackupGists,
  SaveGitHubToken,
  StartGitHubDeviceFlow,
  WaitGitHubDeviceAuth,
} from "../../wailsjs/go/system/System";

const { toastWarningMock, toastErrorMock } = vi.hoisted(() => ({
  toastWarningMock: vi.fn(),
  toastErrorMock: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { error: toastErrorMock, warning: toastWarningMock, info: vi.fn(), success: vi.fn() },
}));

describe("BackupSection GitHub auth restore and device flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupStore.setState(useAutoBackupStore.getInitialState());
    useBackupDestinationsStore.setState(useBackupDestinationsStore.getInitialState());
    vi.mocked(GetGitHubToken).mockResolvedValue("stored-token");
    vi.mocked(GetStoredGitHubUser).mockResolvedValue("stored-user");
    vi.mocked(GetWebDAVConfig).mockResolvedValue(new system.WebDAVStoredConfig());
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(
      system.AutoBackupSettings.createFrom({
        enabled: false,
        passwordSet: false,
        intervalMinutes: 30,
        keep: 10,
        targets: [],
        localDir: "",
      })
    );
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      system.AutoBackupStatus.createFrom({ running: false, targets: [] })
    );
    vi.mocked(ListBackupGists).mockResolvedValue([]);
  });

  it("keeps the stored login when GitHub validation fails transiently", async () => {
    vi.mocked(GetGitHubUser).mockRejectedValue(new Error("GitHub API 错误: 503"));

    render(<BackupSection />);

    expect(await screen.findByText("backup.gistLoggedIn")).toBeInTheDocument();
    await waitFor(() => expect(GetGitHubUser).toHaveBeenCalledWith("stored-token"));
    expect(ClearGitHubToken).not.toHaveBeenCalled();
    expect(toastWarningMock).not.toHaveBeenCalled();
  });

  it("clears the stored login and warns the user when GitHub explicitly rejects the token", async () => {
    vi.mocked(GetGitHubUser).mockRejectedValue(new Error("[GITHUB_TOKEN_INVALID] GitHub API 错误: 401"));

    render(<BackupSection />);

    await waitFor(() => expect(ClearGitHubToken).toHaveBeenCalledOnce());
    expect(screen.getByTestId("dest-github-login")).toBeInTheDocument();
    expect(toastWarningMock).toHaveBeenCalledWith("backup.gistTokenExpired");
  });

  it("cancels Device Flow cleanly via Escape and ignores [GITHUB_AUTH_CANCELED] without showing error toast", async () => {
    const user = userEvent.setup();
    vi.mocked(GetGitHubToken).mockResolvedValue("");
    vi.mocked(GetStoredGitHubUser).mockResolvedValue("");
    vi.mocked(StartGitHubDeviceFlow).mockResolvedValue(
      new backup_svc.DeviceFlowInfo({
        deviceCode: "dev-1",
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 5,
      })
    );
    let rejectWait!: (err: Error) => void;
    vi.mocked(WaitGitHubDeviceAuth).mockImplementation(() => new Promise<string>((_res, rej) => (rejectWait = rej)));
    vi.mocked(CancelGitHubAuth).mockImplementation(async () => {
      rejectWait(new Error("[GITHUB_AUTH_CANCELED]: authorization canceled"));
    });

    render(<BackupSection />);

    await user.click(await screen.findByTestId("dest-github-login"));
    expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "backup.deviceFlowCopyCode" })).toBeInTheDocument();

    // Pressing Escape invokes onOpenChange(false) -> CancelGitHubAuth
    await user.keyboard("{Escape}");
    await waitFor(() => expect(CancelGitHubAuth).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText("ABCD-1234")).not.toBeInTheDocument());
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("shows a failed stored-login read with retry instead of treating it as signed out", async () => {
    const user = userEvent.setup();
    vi.mocked(GetGitHubToken).mockRejectedValueOnce(new Error("解密 GitHub Token 失败")).mockResolvedValueOnce("");

    render(<BackupSection />);

    const row = await screen.findByTestId("dest-row-gist");
    expect(await within(row).findByRole("alert")).toHaveTextContent("解密 GitHub Token 失败");
    expect(within(row).queryByText("backup.dest.notSignedIn")).toBeNull();

    await user.click(within(row).getByTestId("dest-github-retry"));
    expect(await within(row).findByText("backup.dest.notSignedIn")).toBeInTheDocument();
  });

  it("reports a failure to persist the refreshed GitHub login name", async () => {
    vi.mocked(GetGitHubUser).mockResolvedValue(new backup_svc.GitHubUser({ login: "renamed-user" }));
    vi.mocked(SaveGitHubToken).mockRejectedValueOnce(new Error("write config failed"));

    render(<BackupSection />);

    await waitFor(() => expect(SaveGitHubToken).toHaveBeenCalledWith("stored-token", "renamed-user"));
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("write config failed"));
  });

  it("reports a failure to clear an expired token instead of pretending it was signed out", async () => {
    vi.mocked(GetGitHubUser).mockRejectedValue(new Error("[GITHUB_TOKEN_INVALID] GitHub API 错误: 401"));
    vi.mocked(ClearGitHubToken).mockRejectedValueOnce(new Error("write config failed"));

    render(<BackupSection />);

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("write config failed"));
  });

  it("reports a failed Device Flow cancellation", async () => {
    const user = userEvent.setup();
    vi.mocked(GetGitHubToken).mockResolvedValue("");
    vi.mocked(GetStoredGitHubUser).mockResolvedValue("");
    vi.mocked(StartGitHubDeviceFlow).mockResolvedValue(
      new backup_svc.DeviceFlowInfo({
        deviceCode: "dev-1",
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 5,
      })
    );
    vi.mocked(WaitGitHubDeviceAuth).mockReturnValue(new Promise<string>(() => {}));
    vi.mocked(CancelGitHubAuth).mockRejectedValueOnce(new Error("cancel failed"));

    render(<BackupSection />);

    await user.click(await screen.findByTestId("dest-github-login"));
    await user.click(await screen.findByRole("button", { name: "action.cancel" }));
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("cancel failed"));
  });
});
