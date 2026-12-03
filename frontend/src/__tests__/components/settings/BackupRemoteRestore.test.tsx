import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { BackupSection } from "@/components/settings/BackupSection";
import { backup_svc, system } from "../../../../wailsjs/go/models";
import {
  ClearWebDAVConfig,
  ExecuteImportFile,
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  GetGitHubToken,
  GetGitHubUser,
  GetStoredGitHubUser,
  GetWebDAVConfig,
  ImportFromGist,
  ImportFromWebDAV,
  ListBackupGists,
  ListLocalAutoBackups,
  ListWebDAVBackups,
  PreviewGistBackup,
  PreviewImportFile,
  PreviewWebDAVBackup,
  SaveWebDAVConfig,
  TestWebDAVConfig,
} from "../../../../wailsjs/go/system/System";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const summary = new backup_svc.BackupSummary({
  version: "1.0",
  exported_at: "2026-11-01T09:30:00Z",
  encrypted: true,
  includes_credentials: true,
  asset_count: 3,
  group_count: 1,
  credential_count: 2,
  policy_group_count: 1,
  forward_count: 1,
});

const emptyResult = new backup_svc.ImportResult({});

describe("BackupSection unified destinations & snapshot restore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupStore.setState(useAutoBackupStore.getInitialState());
    useBackupDestinationsStore.setState(useBackupDestinationsStore.getInitialState());
    vi.mocked(GetGitHubToken).mockResolvedValue("");
    vi.mocked(GetStoredGitHubUser).mockResolvedValue("");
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
      system.AutoBackupStatus.createFrom({
        running: false,
        targets: [],
      })
    );
    vi.mocked(ListBackupGists).mockResolvedValue([]);
    vi.mocked(ListWebDAVBackups).mockResolvedValue([]);
    vi.mocked(ListLocalAutoBackups).mockResolvedValue([]);
  });

  it("restores from WebDAV snapshot list: wrong password stays on decrypt step, defaults enable all present modules", async () => {
    const user = userEvent.setup();
    const backupName = "opskat-backup-20261101.encrypted.json";
    vi.mocked(GetWebDAVConfig).mockResolvedValue(
      new system.WebDAVStoredConfig({ configured: true, url: "https://dav.example.com/", authType: "none" })
    );
    vi.mocked(ListWebDAVBackups).mockResolvedValue([
      new backup_svc.WebDAVBackupInfo({
        name: backupName,
        size: 2048,
        updatedAt: "2026-11-01T09:30:00Z",
        auto: false,
      }),
    ]);
    vi.mocked(PreviewWebDAVBackup)
      .mockRejectedValueOnce(new Error("解密失败，密码错误或数据损坏"))
      .mockResolvedValueOnce(summary);
    vi.mocked(ImportFromWebDAV).mockResolvedValue(emptyResult);

    render(<BackupSection />);

    // Human-readable size (2.0 KB) and direct per-row Restore button
    const row = await screen.findByTestId(`webdav-snapshot-${backupName}`);
    expect(within(row).getByText("2.0 KB")).toBeInTheDocument();
    await user.click(screen.getByTestId(`webdav-restore-${backupName}`));

    const password = await screen.findByPlaceholderText("backup.password");
    await user.type(password, "wrong");
    await user.click(screen.getByRole("button", { name: "backup.decryptPreview" }));

    expect(await screen.findByText("解密失败，密码错误或数据损坏")).toBeInTheDocument();
    expect(PreviewWebDAVBackup).toHaveBeenCalledWith(backupName, "wrong");
    expect(screen.queryByTestId("backup-mode-merge")).not.toBeInTheDocument();
    expect(ImportFromWebDAV).not.toHaveBeenCalled();

    await user.clear(screen.getByPlaceholderText("backup.password"));
    await user.type(screen.getByPlaceholderText("backup.password"), "right");
    await user.click(screen.getByRole("button", { name: "backup.decryptPreview" }));

    expect(await screen.findByTestId("backup-mode-merge")).toHaveAttribute("aria-checked", "true");
    // All present modules default ON
    expect(screen.getByRole("switch", { name: /backup\.importAssets/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: /backup\.importCredentials/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: /backup\.importPolicyGroups/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: /backup\.importForwards/ })).toBeChecked();

    await user.click(screen.getByTestId("backup-import-submit"));

    await waitFor(() => expect(ImportFromWebDAV).toHaveBeenCalledOnce());
    const [name, pw, opts] = vi.mocked(ImportFromWebDAV).mock.calls[0];
    expect(name).toBe(backupName);
    expect(pw).toBe("right");
    expect(opts).toMatchObject({
      mode: "merge",
      import_assets: true,
      import_credentials: true,
      import_policy_groups: true,
      import_forwards: true,
    });
  });

  it("restores from Gist snapshot row and requires ConfirmDialog for replace mode", async () => {
    const user = userEvent.setup();
    vi.mocked(GetGitHubToken).mockResolvedValue("gh-token");
    vi.mocked(GetStoredGitHubUser).mockResolvedValue("octo");
    vi.mocked(GetGitHubUser).mockResolvedValue(new backup_svc.GitHubUser({ login: "octo" }));
    vi.mocked(ListBackupGists).mockResolvedValue([
      new backup_svc.GistInfo({
        id: "gist-1",
        description: "OpsKat Backup - 2026-11-01 09:30",
        updatedAt: "2026-11-01T09:30:00Z",
        htmlUrl: "https://gist.github.com/octo/gist-1",
      }),
    ]);
    vi.mocked(PreviewGistBackup).mockResolvedValue(summary);
    vi.mocked(ImportFromGist).mockResolvedValue(emptyResult);

    render(<BackupSection />);

    await screen.findByText("backup.gistLoggedIn");
    await user.click(screen.getByTestId("snapshot-tab-gist"));
    await user.click(await screen.findByTestId("gist-restore-gist-1"));

    await user.type(await screen.findByPlaceholderText("backup.password"), "secret");
    await user.click(screen.getByRole("button", { name: "backup.decryptPreview" }));

    expect(PreviewGistBackup).toHaveBeenCalledWith("gist-1", "secret", "gh-token");
    await user.click(await screen.findByTestId("backup-mode-replace"));
    expect(screen.getByText("backup.replaceWarning")).toBeInTheDocument();

    const submitButton = screen.getByTestId("backup-import-submit");
    expect(submitButton).toHaveAttribute("data-variant", "destructive");
    await user.click(submitButton);

    // Must confirm in ConfirmDialog first
    expect(ImportFromGist).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("backup-replace-confirm"));

    await waitFor(() => expect(ImportFromGist).toHaveBeenCalledOnce());
    const [gistId, pw, token, opts] = vi.mocked(ImportFromGist).mock.calls[0];
    expect([gistId, pw, token]).toEqual(["gist-1", "secret", "gh-token"]);
    expect(opts).toMatchObject({ mode: "replace", import_credentials: true, import_policy_groups: true });
  });

  it("lists and restores local automatic backups via ListLocalAutoBackups", async () => {
    const user = userEvent.setup();
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(
      system.AutoBackupSettings.createFrom({
        enabled: true,
        passwordSet: true,
        intervalMinutes: 30,
        keep: 10,
        targets: ["local"],
        localDir: "/Users/demo/AutoBackups",
      })
    );
    vi.mocked(ListLocalAutoBackups).mockResolvedValue([
      system.LocalAutoBackupInfo.createFrom({
        name: "opskat-backup-auto-20261101-093000.encrypted.json",
        path: "/Users/demo/AutoBackups/opskat-backup-auto-20261101-093000.encrypted.json",
        size: 4096,
        updatedAt: "2026-11-01T09:30:00Z",
      }),
    ]);
    vi.mocked(PreviewImportFile).mockResolvedValue(summary);
    vi.mocked(ExecuteImportFile).mockResolvedValue(emptyResult);

    render(<BackupSection />);

    await user.click(screen.getByTestId("snapshot-tab-local"));
    await user.click(await screen.findByTestId("local-restore-opskat-backup-auto-20261101-093000.encrypted.json"));

    await user.type(await screen.findByPlaceholderText("backup.password"), "auto-pw");
    await user.click(screen.getByRole("button", { name: "backup.decryptPreview" }));
    expect(PreviewImportFile).toHaveBeenCalledWith(
      "/Users/demo/AutoBackups/opskat-backup-auto-20261101-093000.encrypted.json",
      "auto-pw"
    );

    await user.click(await screen.findByTestId("backup-import-submit"));
    await waitFor(() =>
      expect(ExecuteImportFile).toHaveBeenCalledWith(
        "/Users/demo/AutoBackups/opskat-backup-auto-20261101-093000.encrypted.json",
        "auto-pw",
        expect.objectContaining({ mode: "merge", import_assets: true })
      )
    );
  });

  it("configures WebDAV via modal dialog and confirms before clearing", async () => {
    const user = userEvent.setup();
    vi.mocked(TestWebDAVConfig).mockResolvedValue(new backup_svc.WebDAVTestResult({ moveSupported: true }));
    vi.mocked(SaveWebDAVConfig).mockResolvedValue(undefined);
    vi.mocked(ClearWebDAVConfig).mockResolvedValue(undefined);

    render(<BackupSection />);

    await user.click(await screen.findByTestId("dest-webdav-configure"));
    const dialog = await screen.findByTestId("webdav-config-dialog");

    await user.type(within(dialog).getByLabelText("backup.webdavURL"), "https://dav.example.com/");
    await user.click(within(dialog).getByTestId("webdav-auth-none"));
    await user.click(within(dialog).getByTestId("webdav-config-test"));
    await waitFor(() =>
      expect(TestWebDAVConfig).toHaveBeenCalledWith(
        expect.objectContaining({ url: "https://dav.example.com/", authType: "none" })
      )
    );

    vi.mocked(GetWebDAVConfig).mockResolvedValue(
      new system.WebDAVStoredConfig({ configured: true, url: "https://dav.example.com/", authType: "none" })
    );
    await user.click(within(dialog).getByTestId("webdav-config-save"));
    await waitFor(() => expect(SaveWebDAVConfig).toHaveBeenCalledOnce());

    await user.click(await screen.findByTestId("dest-webdav-clear"));
    expect(ClearWebDAVConfig).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("dest-webdav-clear-confirm"));
    await waitFor(() => expect(ClearWebDAVConfig).toHaveBeenCalledOnce());
  });

  it("shows a failed auto-backup settings load as an error, not as an unconfigured local folder", async () => {
    const user = userEvent.setup();
    vi.mocked(GetAutoBackupSettings).mockRejectedValue(new Error("cfg boom"));

    render(<BackupSection />);

    const localRow = await screen.findByTestId("dest-row-local");
    expect(await within(localRow).findByText("cfg boom")).toBeInTheDocument();
    expect(within(localRow).queryByText("backup.dest.notConfigured")).toBeNull();

    await user.click(screen.getByTestId("snapshot-tab-local"));
    const snapshots = screen.getByTestId("backup-snapshots-card");
    expect(within(snapshots).getByTestId("async-state-error")).toHaveTextContent("cfg boom");
    expect(within(snapshots).queryByText("backup.unconfiguredLocal")).toBeNull();
  });

  it("shows a failed WebDAV config load as an error in the snapshot list, not as unconfigured", async () => {
    vi.mocked(GetWebDAVConfig).mockRejectedValue(new Error("dav cfg boom"));

    render(<BackupSection />);

    const snapshots = await screen.findByTestId("backup-snapshots-card");
    expect(await within(snapshots).findByTestId("async-state-error")).toHaveTextContent("dav cfg boom");
    expect(within(snapshots).queryByText("backup.unconfiguredWebDAV")).toBeNull();
  });
});
