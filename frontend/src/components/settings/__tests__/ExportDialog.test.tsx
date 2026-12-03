import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportDialog } from "@/components/settings/ExportDialog";
import { ExportToFile } from "../../../../wailsjs/go/system/System";
import { ClipboardSetText } from "../../../../wailsjs/runtime/runtime";
import { toast } from "sonner";

const { notifySuccessMock, notifyCopiedMock } = vi.hoisted(() => ({
  notifySuccessMock: vi.fn(),
  notifyCopiedMock: vi.fn(),
}));
vi.mock("@/lib/notify", () => ({ notifySuccess: notifySuccessMock, notifyCopied: notifyCopiedMock }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));

describe("ExportDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows optional password input in file mode, reveals generated password, copies it, and handles cancel vs save", async () => {
    const user = userEvent.setup();
    vi.mocked(ClipboardSetText).mockResolvedValue(true);
    const onOpenChange = vi.fn();

    render(<ExportDialog open onOpenChange={onOpenChange} mode="file" />);

    expect(screen.getByText("backup.exportTitleFile")).toBeInTheDocument();
    const passwordInput = screen.getByLabelText(/backup\.password/) as HTMLInputElement;
    expect(passwordInput.type).toBe("password");

    // Generate password -> automatically reveals plaintext and enables copy button
    await user.click(screen.getByTestId("export-generate-password"));
    expect(passwordInput.type).toBe("text");
    expect(passwordInput.value.length).toBe(20);
    const generated = passwordInput.value;

    await user.click(screen.getByTestId("export-copy-password"));
    expect(ClipboardSetText).toHaveBeenCalledWith(generated);
    await waitFor(() => expect(notifyCopiedMock).toHaveBeenCalledWith("action.copied"));

    // User cancels save dialog -> ExportToFile returns "" -> silent, dialog stays open
    vi.mocked(ExportToFile).mockResolvedValueOnce("");
    await user.click(screen.getByRole("button", { name: /backup\.exportActionFile/ }));
    await waitFor(() => expect(ExportToFile).toHaveBeenCalledWith(generated, expect.anything()));
    expect(notifySuccessMock).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // User picks a path -> ExportToFile returns path -> notifySuccess and close
    vi.mocked(ExportToFile).mockResolvedValueOnce("/tmp/opskat-backup.encrypted.json");
    await user.click(screen.getByRole("button", { name: /backup\.exportActionFile/ }));
    await waitFor(() => expect(notifySuccessMock).toHaveBeenCalledWith("backup.exportSuccess"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("reports a failed password copy instead of claiming it was copied", async () => {
    const user = userEvent.setup();
    vi.mocked(ClipboardSetText).mockRejectedValueOnce(new Error("clipboard unavailable"));

    render(<ExportDialog open onOpenChange={vi.fn()} mode="file" />);
    await user.click(screen.getByTestId("export-generate-password"));
    await user.click(screen.getByTestId("export-copy-password"));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("action.copyFailed: clipboard unavailable"));
    expect(notifyCopiedMock).not.toHaveBeenCalled();
  });

  it("uses dynamic title and submit button for webdav and gist modes", () => {
    const { rerender } = render(<ExportDialog open onOpenChange={vi.fn()} mode="webdav" />);
    expect(screen.getByText("backup.exportTitleWebDAV")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /backup\.exportActionWebDAV/ })).toBeDisabled();

    rerender(<ExportDialog open onOpenChange={vi.fn()} mode="gist" />);
    expect(screen.getByText("backup.exportTitleGist")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /backup\.exportActionGist/ })).toBeDisabled();
  });
});
