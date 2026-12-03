import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { TooltipProvider } from "@opskat/ui";
import { Sidebar } from "@/components/layout/Sidebar";
import { startAutoBackupSync, useAutoBackupStore } from "@/stores/autoBackupStore";
import { system } from "../../../wailsjs/go/models";
import {
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  SaveAutoBackupSettings,
  SelectAutoBackupDirectory,
} from "../../../wailsjs/go/system/System";
import { EventsOn } from "../../../wailsjs/runtime/runtime";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

function renderSidebar() {
  render(
    <TooltipProvider>
      <Sidebar activePage="home" onPageChange={vi.fn()} onHideSidebar={vi.fn()} />
    </TooltipProvider>
  );
}

function emitStatus() {
  const call = vi.mocked(EventsOn).mock.calls.find((c) => c[0] === "autobackup:status");
  if (!call) throw new Error("autobackup:status handler not registered");
  return act(async () => (call[1] as () => void)());
}

function settings(over: Partial<system.AutoBackupSettings> = {}) {
  return system.AutoBackupSettings.createFrom({
    enabled: true,
    passwordSet: true,
    intervalMinutes: 30,
    keep: 10,
    targets: ["webdav"],
    localDir: "",
    ...over,
  });
}

function webdavStatus(lastCheckResult: string, errorCode: string) {
  return system.AutoBackupStatus.createFrom({
    running: false,
    lastCheckResult,
    lastCheckErrorCode: "",
    targets: [{ id: "webdav", available: true, errorCode }],
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("autoBackupStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupStore.setState(useAutoBackupStore.getInitialState());
    vi.mocked(EventsOn).mockReturnValue(vi.fn());
    vi.mocked(GetAutoBackupSettings).mockResolvedValue(settings());
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(webdavStatus("written", ""));
  });

  describe("health sync", () => {
    it("shows a destructive dot on the Sidebar and warns once on a healthy -> error transition", async () => {
      startAutoBackupSync();
      renderSidebar();
      await waitFor(() => expect(useAutoBackupStore.getState().loadState.status).toBe("ready"));
      expect(screen.queryByTestId("sidebar-autobackup-error-dot")).toBeNull();

      vi.mocked(GetAutoBackupStatus).mockResolvedValue(webdavStatus("failed", "failed"));
      await emitStatus();
      expect(await screen.findByTestId("sidebar-autobackup-error-dot")).toBeInTheDocument();
      expect(toast.warning).toHaveBeenCalledTimes(1);

      // Repeated failure event must not spam toast.warning
      await emitStatus();
      expect(toast.warning).toHaveBeenCalledTimes(1);

      // Recovery clears the dot
      vi.mocked(GetAutoBackupStatus).mockResolvedValue(webdavStatus("written", ""));
      await emitStatus();
      await waitFor(() => expect(screen.queryByTestId("sidebar-autobackup-error-dot")).toBeNull());
    });

    it("reports a failed initial read instead of silently keeping the badge state", async () => {
      vi.mocked(GetAutoBackupSettings).mockRejectedValue(new Error("config not loaded"));

      startAutoBackupSync();

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("config not loaded")));
    });

    it("reports a failed refresh after a status event instead of keeping stale state silently", async () => {
      startAutoBackupSync();
      await waitFor(() => expect(useAutoBackupStore.getState().loadState.status).toBe("ready"));

      vi.mocked(GetAutoBackupStatus).mockRejectedValueOnce(new Error("status boom"));
      await emitStatus();

      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("status boom"));
    });
  });

  describe("settings writes", () => {
    it("runs a folder pick after an in-flight save and builds it on the settings that save wrote", async () => {
      let backend = settings({ targets: ["local"], localDir: "/old" });
      vi.mocked(GetAutoBackupSettings).mockImplementation(async () => backend);
      const firstSave = deferred();
      vi.mocked(SaveAutoBackupSettings)
        .mockImplementationOnce(async (input) => {
          await firstSave.promise;
          backend = settings({ ...input, passwordSet: true });
        })
        .mockImplementationOnce(async (input) => {
          backend = settings({ ...input, passwordSet: true });
        });
      vi.mocked(SelectAutoBackupDirectory).mockResolvedValue("/picked");
      await useAutoBackupStore.getState().load();

      const { save, pickLocalDir } = useAutoBackupStore.getState();
      const saving = save(
        new system.AutoBackupSaveInput({
          enabled: true,
          password: "",
          intervalMinutes: 60,
          keep: 30,
          targets: ["local"],
          localDir: "/old",
        })
      );
      const picking = pickLocalDir();
      await act(async () => {
        await Promise.resolve();
      });
      // The pick waits for the in-flight save instead of writing over it with the values it read before.
      expect(SaveAutoBackupSettings).toHaveBeenCalledTimes(1);

      firstSave.resolve();
      await act(async () => {
        await Promise.all([saving, picking]);
      });

      expect(vi.mocked(SaveAutoBackupSettings).mock.calls[1][0]).toMatchObject({
        intervalMinutes: 60,
        keep: 30,
        localDir: "/picked",
      });
      expect(backend).toMatchObject({ intervalMinutes: 60, keep: 30, localDir: "/picked" });
      expect(useAutoBackupStore.getState().settings).toMatchObject({ intervalMinutes: 60, localDir: "/picked" });
    });
  });
});
