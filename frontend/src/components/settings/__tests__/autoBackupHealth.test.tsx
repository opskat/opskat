import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { useAutoBackupHealth, useAutoBackupHealthSync } from "@/components/settings/autoBackupHealth";
import { GetAutoBackupSettings, GetAutoBackupStatus } from "../../../../wailsjs/go/system/System";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

function SyncHarness() {
  useAutoBackupHealthSync();
  return null;
}

describe("useAutoBackupHealthSync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAutoBackupHealth.getState().reset();
    vi.mocked(GetAutoBackupStatus).mockResolvedValue({ running: false, targets: [] } as never);
  });

  it("reports a failed health read instead of silently keeping the badge state", async () => {
    vi.mocked(GetAutoBackupSettings).mockRejectedValue(new Error("config not loaded"));

    render(<SyncHarness />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("config not loaded")));
  });
});
