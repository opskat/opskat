import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WebDAVConfigDialog, type WebDAVFormValues } from "../WebDAVConfigDialog";
import { backup_svc } from "../../../../wailsjs/go/models";
import { TestWebDAVConfig } from "../../../../wailsjs/go/system/System";
import { toast } from "sonner";

const { notifySuccessMock } = vi.hoisted(() => ({ notifySuccessMock: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notifySuccess: notifySuccessMock, notifyCopied: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const initial: WebDAVFormValues = {
  url: "https://dav.example.com/",
  authType: "none",
  username: "",
  password: "",
  token: "",
};

function renderDialog() {
  render(<WebDAVConfigDialog open onOpenChange={vi.fn()} initial={initial} onSaved={vi.fn()} />);
}

describe("WebDAVConfigDialog connection test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("warns that a server without MOVE can't be used for automatic backup", async () => {
    vi.mocked(TestWebDAVConfig).mockResolvedValue(new backup_svc.WebDAVTestResult({ moveSupported: false }));
    renderDialog();

    await userEvent.click(screen.getByTestId("webdav-config-test"));

    expect(await screen.findByTestId("webdav-move-unsupported")).toHaveTextContent("backup.webdavMoveUnsupported");
    expect(notifySuccessMock).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("drops the MOVE warning once the URL changes", async () => {
    vi.mocked(TestWebDAVConfig).mockResolvedValue(new backup_svc.WebDAVTestResult({ moveSupported: false }));
    renderDialog();
    await userEvent.click(screen.getByTestId("webdav-config-test"));
    await screen.findByTestId("webdav-move-unsupported");

    await userEvent.type(screen.getByLabelText("backup.webdavURL"), "other/");

    expect(screen.queryByTestId("webdav-move-unsupported")).toBeNull();
  });

  it("reports plain success when the server supports MOVE", async () => {
    vi.mocked(TestWebDAVConfig).mockResolvedValue(new backup_svc.WebDAVTestResult({ moveSupported: true }));
    renderDialog();

    await userEvent.click(screen.getByTestId("webdav-config-test"));

    expect(notifySuccessMock).toHaveBeenCalledWith("backup.webdavTestSuccess");
    expect(screen.queryByTestId("webdav-move-unsupported")).toBeNull();
  });
});
