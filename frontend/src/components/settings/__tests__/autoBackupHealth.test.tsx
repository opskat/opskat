import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { TooltipProvider } from "@opskat/ui";
import { Sidebar } from "@/components/layout/Sidebar";
import { useAutoBackupHealth, useAutoBackupHealthSync } from "@/components/settings/autoBackupHealth";
import { GetAutoBackupSettings, GetAutoBackupStatus } from "../../../../wailsjs/go/system/System";
import { EventsOn } from "../../../../wailsjs/runtime/runtime";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

function SyncHarness() {
  useAutoBackupHealthSync();
  return null;
}

function renderWithSidebar() {
  render(
    <TooltipProvider>
      <SyncHarness />
      <Sidebar activePage="home" onPageChange={vi.fn()} onHideSidebar={vi.fn()} />
    </TooltipProvider>
  );
}

function emitStatus() {
  const call = vi.mocked(EventsOn).mock.calls.find((c) => c[0] === "autobackup:status");
  if (!call) throw new Error("autobackup:status handler not registered");
  return act(async () => (call[1] as () => void)());
}

function webdavStatus(lastCheckResult: string, errorCode: string) {
  return {
    running: false,
    lastCheckResult,
    lastCheckErrorCode: "",
    targets: [{ id: "webdav", available: true, errorCode }],
  } as never;
}

describe("useAutoBackupHealthSync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupHealth.getState().reset();
    vi.mocked(EventsOn).mockReturnValue(vi.fn());
    vi.mocked(GetAutoBackupSettings).mockResolvedValue({
      enabled: true,
      passwordSet: true,
      intervalMinutes: 30,
      keep: 10,
      targets: ["webdav"],
      localDir: "",
    } as never);
    vi.mocked(GetAutoBackupStatus).mockResolvedValue(webdavStatus("written", ""));
  });

  it("shows a destructive dot on the Sidebar and warns once on a healthy -> error transition", async () => {
    renderWithSidebar();
    await waitFor(() => expect(GetAutoBackupStatus).toHaveBeenCalled());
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

  it("reports a failed health read instead of silently keeping the badge state", async () => {
    vi.mocked(GetAutoBackupSettings).mockRejectedValue(new Error("config not loaded"));

    render(<SyncHarness />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("config not loaded")));
  });
});
