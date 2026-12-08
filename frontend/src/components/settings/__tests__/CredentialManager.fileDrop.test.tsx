import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@opskat/ui";
import { CredentialManager } from "@/components/settings/CredentialManager";
import { ListAgentSources, ListCredentials } from "../../../../wailsjs/go/system/System";
import { OnFileDrop, OnFileDropOff } from "../../../../wailsjs/runtime/runtime";
import {
  registerFileDropTarget,
  resetTerminalFileDropCoordinatorForTest,
} from "@/components/terminal/terminalFileDropCoordinator";

type DropCallback = (x: number, y: number, paths: string[]) => void;

/** Wails 只有一个全局拖放回调：OnFileDrop 覆盖它，OnFileDropOff 清掉它。 */
let wailsDropCallback: DropCallback | null = null;

function wailsDrop(x: number, y: number, paths: string[]) {
  wailsDropCallback?.(x, y, paths);
}

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return { left, top, right, bottom, width: right - left, height: bottom - top } as DOMRect;
}

function renderManager() {
  return render(
    <TooltipProvider>
      <CredentialManager />
    </TooltipProvider>
  );
}

async function openImportDialog() {
  renderManager();
  await screen.findByText("sshKey.empty");
  await userEvent.click(screen.getByRole("button", { name: "sshKey.import" }));
  const zone = await screen.findByTestId("ssh-key-import-dropzone");
  vi.spyOn(zone, "getBoundingClientRect").mockReturnValue(rect(0, 0, 400, 160));
  return zone;
}

describe("CredentialManager key import file drop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTerminalFileDropCoordinatorForTest();
    wailsDropCallback = null;
    vi.mocked(OnFileDrop).mockImplementation((cb: DropCallback) => {
      wailsDropCallback = cb;
    });
    vi.mocked(OnFileDropOff).mockImplementation(() => {
      wailsDropCallback = null;
    });
    vi.mocked(ListCredentials).mockResolvedValue([]);
    vi.mocked(ListAgentSources).mockResolvedValue([]);
  });

  afterEach(() => {
    resetTerminalFileDropCoordinatorForTest();
  });

  it("selects a key file dropped onto the import drop zone", async () => {
    await openImportDialog();

    await act(async () => {
      wailsDrop(10, 10, ["/home/me/.ssh/id_ed25519"]);
    });

    expect(await screen.findByText("/home/me/.ssh/id_ed25519")).toBeInTheDocument();
    expect(screen.getByText("sshKey.dropped")).toBeInTheDocument();
  });

  it("shares the single Wails drop callback with other drop targets instead of taking it over", async () => {
    const otherDrop = vi.fn();
    const unregisterOther = registerFileDropTarget({
      getRect: () => rect(0, 200, 400, 600),
      onDrop: otherDrop,
    });

    await openImportDialog();

    // While the import dialog is open, a drop outside its zone still reaches the other target.
    await act(async () => {
      wailsDrop(10, 300, ["/tmp/a.txt"]);
    });
    expect(otherDrop).toHaveBeenCalledWith(["/tmp/a.txt"]);
    expect(screen.queryByText("/tmp/a.txt")).not.toBeInTheDocument();

    // Closing the dialog must not tear down the listener the other target relies on.
    await userEvent.keyboard("{Escape}");
    await act(async () => {
      wailsDrop(10, 300, ["/tmp/b.txt"]);
    });
    expect(otherDrop).toHaveBeenCalledWith(["/tmp/b.txt"]);

    unregisterOther();
  });
});
