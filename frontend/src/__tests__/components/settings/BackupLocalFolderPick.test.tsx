import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { BackupSection } from "@/components/settings/BackupSection";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { system } from "../../../../wailsjs/go/models";
import {
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  GetGitHubToken,
  GetStoredGitHubUser,
  GetWebDAVConfig,
  ListBackupGists,
  ListLocalAutoBackups,
  ListWebDAVBackups,
  SaveAutoBackupSettings,
  SelectAutoBackupDirectory,
} from "../../../../wailsjs/go/system/System";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
const { notifySuccessMock } = vi.hoisted(() => ({ notifySuccessMock: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notifyCopied: vi.fn(), notifySuccess: notifySuccessMock }));

type StoredSettings = Omit<system.AutoBackupSettings, "convertValues">;

/** 后端的自动备份设置：Save 写入、Get 读出，用来观察两张卡片各自写了什么。 */
let backend: StoredSettings;

function target(id: string, available = true) {
  return system.AutoBackupTargetStatus.createFrom({ id, available });
}

describe("BackupSection local folder pick vs. the auto-backup card's unsaved edits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupStore.setState(useAutoBackupStore.getInitialState());
    useBackupDestinationsStore.setState(useBackupDestinationsStore.getInitialState());
    backend = {
      enabled: true,
      passwordSet: true,
      intervalMinutes: 30,
      keep: 10,
      targets: ["local"],
      localDir: "/old",
    };
    vi.mocked(GetAutoBackupSettings).mockImplementation(async () => system.AutoBackupSettings.createFrom(backend));
    vi.mocked(SaveAutoBackupSettings).mockImplementation(async (input) => {
      backend = {
        enabled: input.enabled,
        passwordSet: backend.passwordSet || input.password !== "",
        intervalMinutes: input.intervalMinutes,
        keep: input.keep,
        targets: [...input.targets],
        localDir: input.localDir,
      };
    });
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      system.AutoBackupStatus.createFrom({
        running: false,
        targets: [target("webdav"), target("gist"), target("local")],
      })
    );
    vi.mocked(GetGitHubToken).mockResolvedValue("");
    vi.mocked(GetStoredGitHubUser).mockResolvedValue("");
    vi.mocked(GetWebDAVConfig).mockResolvedValue(new system.WebDAVStoredConfig());
    vi.mocked(ListBackupGists).mockResolvedValue([]);
    vi.mocked(ListWebDAVBackups).mockResolvedValue([]);
    vi.mocked(ListLocalAutoBackups).mockResolvedValue([]);
  });

  it("saves only the folder, keeps the card's other unsaved edits, and the card follows the newly picked folder", async () => {
    const user = userEvent.setup();
    render(<BackupSection />);

    const card = await screen.findByTestId("auto-backup-card");
    const localRow = await within(card).findByTestId("auto-backup-target-local");
    expect(within(localRow).getByRole("textbox")).toHaveValue("/old");

    // Unsaved edits in the auto-backup card: a new password and a folder picked inside the card.
    await user.type(within(card).getByLabelText("autoBackup.password"), "pw-1");
    await user.type(within(card).getByLabelText("autoBackup.passwordConfirm"), "pw-1");
    vi.mocked(SelectAutoBackupDirectory).mockResolvedValueOnce("/draft");
    await user.click(within(localRow).getByRole("button", { name: /autoBackup.local.pick/ }));
    expect(within(localRow).getByRole("textbox")).toHaveValue("/draft");
    expect(SaveAutoBackupSettings).not.toHaveBeenCalled();

    // Then the user picks a folder from the storage-locations card above.
    vi.mocked(SelectAutoBackupDirectory).mockResolvedValueOnce("/picked");
    await user.click(screen.getByTestId("dest-local-pick"));

    // The destinations card writes only the folder; the card's unsaved password is not persisted by another button.
    await waitFor(() => expect(SaveAutoBackupSettings).toHaveBeenCalledOnce());
    expect(vi.mocked(SaveAutoBackupSettings).mock.calls[0][0]).toMatchObject({
      enabled: true,
      password: "",
      intervalMinutes: 30,
      keep: 10,
      targets: ["local"],
      localDir: "/picked",
    });

    // The latest explicit folder choice wins in the card too; the other unsaved edits stay.
    await waitFor(() => expect(within(localRow).getByRole("textbox")).toHaveValue("/picked"));
    expect(within(card).getByLabelText("autoBackup.password")).toHaveValue("pw-1");
    expect(within(card).getByText("autoBackup.unsavedHint")).toBeInTheDocument();

    // Saving the card afterwards does not revert the folder picked above.
    await user.click(within(card).getByRole("button", { name: /autoBackup.save/ }));
    await waitFor(() => expect(SaveAutoBackupSettings).toHaveBeenCalledTimes(2));
    expect(vi.mocked(SaveAutoBackupSettings).mock.calls[1][0]).toMatchObject({
      password: "pw-1",
      localDir: "/picked",
    });
    expect(backend.localDir).toBe("/picked");
    expect(toast.error).not.toHaveBeenCalled();
  });

  // 已知边界：自动备份已启用、只勾了 WebDAV、WebDAV 配置又被清除时，后端要求启用状态下至少有一个可用位置，
  // 只改文件夹的保存会被拒绝。这里只保证失败如实提示、不误报已保存；要放行得改后端校验。
  it("surfaces the backend rejection when only an unavailable WebDAV target is enabled", async () => {
    const user = userEvent.setup();
    backend = { ...backend, targets: ["webdav"], localDir: "" };
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(
      system.AutoBackupStatus.createFrom({
        running: false,
        targets: [target("webdav", false), target("gist", false), target("local", false)],
      })
    );
    vi.mocked(SaveAutoBackupSettings).mockRejectedValueOnce(new Error("至少选择一个备份位置"));
    vi.mocked(SelectAutoBackupDirectory).mockResolvedValueOnce("/picked");
    render(<BackupSection />);

    const localRow = await screen.findByTestId("dest-row-local");
    await within(localRow).findByText("backup.dest.notConfigured");
    await user.click(screen.getByTestId("dest-local-pick"));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("至少选择一个备份位置"));
    expect(notifySuccessMock).not.toHaveBeenCalled();
    expect(within(localRow).getByText("backup.dest.notConfigured")).toBeInTheDocument();
    expect(useAutoBackupStore.getState().settings).toMatchObject({ targets: ["webdav"], localDir: "" });
  });
});
