import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useTerminalThemeStore } from "@/stores/terminalThemeStore";
import { useShortcutStore } from "@/stores/shortcutStore";
import { cloneDefaultMouseShortcuts, MOUSE_SHORTCUTS_BACKUP_KEY } from "@/stores/terminalMouseShortcuts";
import { BackupImportDialog, type BackupImportSource } from "@/components/settings/BackupImportDialog";
import { BACKUP_RESTORED_EVENT } from "@/lib/backupEvents";
import { formatLocalDateTime } from "@/lib/formatDateTime";
import { backup_svc } from "../../../../wailsjs/go/models";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function fileSource(summary: backup_svc.BackupSummary): BackupImportSource {
  return {
    title: "backup.importTitle",
    passwordPrompt: "backup.encryptedFile",
    successMessage: "backup.importSuccess",
    encrypted: false,
    initialSummary: summary,
    preview: vi.fn(),
    execute: vi.fn().mockResolvedValue(new backup_svc.ImportResult({})),
  };
}

describe("BackupImportDialog", () => {
  it("defaults all present modules ON, renders localized counts, full local time, agent sources and custom types", () => {
    const exportedAt = "2026-09-29T08:15:00Z";
    const summary = new backup_svc.BackupSummary({
      version: "1.0",
      exported_at: exportedAt,
      includes_credentials: true,
      asset_count: 2,
      group_count: 1,
      credential_count: 4,
      agent_source_count: 2,
      forward_count: 1,
      policy_group_count: 3,
      has_shortcuts: true,
      has_custom_themes: true,
      custom_type_count: 3,
    });

    render(<BackupImportDialog open onOpenChange={vi.fn()} source={fileSource(summary)} />);

    expect(screen.getByText(formatLocalDateTime(exportedAt))).toBeInTheDocument();
    expect(screen.getByTestId("backup-summary-custom-types")).toBeInTheDocument();
    expect(screen.getByTestId("backup-summary-agent-sources")).toBeInTheDocument();

    // Every module present in the summary is enabled by default
    expect(screen.getByRole("switch", { name: /backup\.importAssets/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: /backup\.importCredentials/ })).toBeChecked();
    expect(screen.getByText(/backup\.importCredentialsWithInline/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /backup\.importForwards/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: /backup\.importPolicyGroups/ })).toBeChecked();
    expect(screen.getByRole("switch", { name: "backup.importShortcuts" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "backup.importThemes" })).toBeChecked();
  });

  it("shows and defaults credentials ON when includes_credentials is true even with zero managed credentials", async () => {
    const summary = new backup_svc.BackupSummary({
      version: "1.0",
      exported_at: "2026-09-29T08:15:00Z",
      includes_credentials: true,
      asset_count: 2,
      group_count: 1,
      credential_count: 0,
    });
    const source = fileSource(summary);

    render(<BackupImportDialog open onOpenChange={vi.fn()} source={source} />);

    const credSwitch = screen.getByRole("switch", { name: /backup\.importCredentials/ });
    expect(credSwitch).toBeChecked();
    expect(screen.getByText(/backup\.importCredentialsInlineOnly/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("backup-import-submit"));
    await waitFor(() => expect(source.execute).toHaveBeenCalledOnce());
    expect(vi.mocked(source.execute).mock.calls[0][1]).toMatchObject({
      import_assets: true,
      import_credentials: true,
      mode: "merge",
    });
  });

  it("disables restore when zero modules are selected", () => {
    const summary = new backup_svc.BackupSummary({
      version: "1.0",
      exported_at: "2026-09-29T00:00:00Z",
      asset_count: 2,
      group_count: 0,
      custom_type_count: 0,
    });

    render(<BackupImportDialog open onOpenChange={vi.fn()} source={fileSource(summary)} />);
    expect(screen.queryByTestId("backup-summary-custom-types")).not.toBeInTheDocument();

    const submit = screen.getByTestId("backup-import-submit");
    expect(submit).toBeEnabled();

    fireEvent.click(screen.getByRole("switch", { name: /backup\.importAssets/ }));
    expect(submit).toBeDisabled();
    expect(screen.getByText("backup.noModuleSelected")).toBeInTheDocument();
  });

  it("requires ConfirmDialog confirmation before executing replace mode", async () => {
    const summary = new backup_svc.BackupSummary({
      version: "1.0",
      exported_at: "2026-09-29T00:00:00Z",
      includes_credentials: true,
      asset_count: 2,
      group_count: 1,
      credential_count: 1,
    });
    const source = fileSource(summary);
    const restoredListener = vi.fn();
    window.addEventListener(BACKUP_RESTORED_EVENT, restoredListener);

    try {
      render(<BackupImportDialog open onOpenChange={vi.fn()} source={source} />);

      fireEvent.click(screen.getByTestId("backup-mode-replace"));
      expect(screen.getByText("backup.replaceWarning")).toBeInTheDocument();

      // Clicking submit opens destructive confirm dialog instead of executing immediately
      fireEvent.click(screen.getByTestId("backup-import-submit"));
      expect(source.execute).not.toHaveBeenCalled();
      expect(await screen.findByText("backup.replaceConfirmTitle")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("backup-replace-confirm"));
      await waitFor(() => expect(source.execute).toHaveBeenCalledOnce());
      expect(vi.mocked(source.execute).mock.calls[0][1]).toMatchObject({
        mode: "replace",
        import_assets: true,
        import_credentials: true,
      });
      await waitFor(() => expect(restoredListener).toHaveBeenCalledOnce());
    } finally {
      window.removeEventListener(BACKUP_RESTORED_EVENT, restoredListener);
    }
  });

  it("keeps the selected custom theme when the backup carries a newer copy of it", async () => {
    const mine = { ...useTerminalThemeStore.getState().getActiveTheme(), id: "custom-mine", name: "Mine" };
    useTerminalThemeStore.setState({ customThemes: [mine], selectedThemeId: "custom-mine" });
    const summary = new backup_svc.BackupSummary({
      version: "1.0",
      exported_at: "2026-09-29T00:00:00Z",
      asset_count: 0,
      group_count: 0,
      has_custom_themes: true,
    });
    const source = fileSource(summary);
    vi.mocked(source.execute).mockResolvedValue(
      new backup_svc.ImportResult({ custom_themes: JSON.stringify([{ ...mine, name: "Mine v2" }]) })
    );
    render(<BackupImportDialog open onOpenChange={vi.fn()} source={source} />);

    // Already enabled by default when has_custom_themes is true
    expect(screen.getByRole("switch", { name: "backup.importThemes" })).toBeChecked();
    fireEvent.click(screen.getByTestId("backup-import-submit"));

    await waitFor(() => expect(useTerminalThemeStore.getState().customThemes[0].name).toBe("Mine v2"));
    expect(useTerminalThemeStore.getState().customThemes).toHaveLength(1);
    expect(useTerminalThemeStore.getState().selectedThemeId).toBe("custom-mine");
  });

  it("restores customized terminal mouse shortcuts embedded under $mouseShortcuts", async () => {
    useShortcutStore.setState({ mouseShortcuts: cloneDefaultMouseShortcuts() });
    const summary = new backup_svc.BackupSummary({
      version: "1.0",
      exported_at: "2026-11-25T00:00:00Z",
      asset_count: 0,
      group_count: 0,
      has_shortcuts: true,
    });
    const source = fileSource(summary);
    vi.mocked(source.execute).mockResolvedValue(
      new backup_svc.ImportResult({
        shortcuts: JSON.stringify({
          [MOUSE_SHORTCUTS_BACKUP_KEY]: { right: "terminal.copyOrPaste", back: "none" },
        }),
      })
    );
    render(<BackupImportDialog open onOpenChange={vi.fn()} source={source} />);

    expect(screen.getByRole("switch", { name: "backup.importShortcuts" })).toBeChecked();
    fireEvent.click(screen.getByTestId("backup-import-submit"));

    await waitFor(() => expect(useShortcutStore.getState().mouseShortcuts.right).toBe("terminal.copyOrPaste"));
    expect(useShortcutStore.getState().mouseShortcuts).toEqual({
      right: "terminal.copyOrPaste",
      middle: "terminal.paste",
      back: "none",
      forward: "tab.next",
    });
  });
});
