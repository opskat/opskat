import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ComponentProps } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@opskat/ui";
import { ImportDialog } from "@/components/settings/ImportDialog";
import { CancelImportSession, ExecuteImport } from "../../wailsjs/go/system/System";
import { import_svc } from "../../wailsjs/go/models";

const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/stores/assetStore", () => {
  const state = {
    refresh: refreshMock,
    groups: [],
    assets: [],
  };
  return {
    useAssetStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
  };
});

function buildEnvelope(
  items: Partial<import_svc.PreviewItem>[],
  opts: { sessionId?: string; sourceId?: string; hasVault?: boolean } = {}
) {
  const groupIds = [...new Set(items.map((item) => item.groupId).filter((id): id is string => Boolean(id)))];
  return import_svc.PreviewEnvelope.createFrom({
    sessionId: opts.sessionId ?? "sess-1",
    sourceId: opts.sourceId ?? "ssh_config",
    preview: import_svc.PreviewResult.createFrom({
      groups: groupIds.map((id) => import_svc.PreviewGroup.createFrom({ id, name: id })),
      hasVault: opts.hasVault ?? false,
      items: items.map((item, i) =>
        import_svc.PreviewItem.createFrom({
          index: item.index ?? i,
          assetType: item.assetType ?? "ssh",
          name: item.name ?? "",
          host: item.host ?? "",
          port: item.port ?? 22,
          username: item.username ?? "",
          authType: item.authType ?? "",
          groupId: item.groupId ?? "",
          groupName: item.groupName ?? "",
          exists: item.exists ?? false,
          hasPassword: item.hasPassword ?? false,
          reason: item.reason ?? "",
          warning: item.warning ?? "",
        })
      ),
    }),
  });
}

function renderDialog(props: Partial<ComponentProps<typeof ImportDialog>> = {}) {
  const base: ComponentProps<typeof ImportDialog> = {
    open: true,
    onOpenChange: vi.fn(),
    envelope: buildEnvelope([{ name: "new-host", host: "2.2.2.2", username: "ubuntu", port: 22 }]),
    title: "SSH Config",
    ...props,
  };
  const view = render(
    <TooltipProvider>
      <ImportDialog {...base} />
    </TooltipProvider>
  );
  return { ...view, props: base };
}

describe("ImportDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ExecuteImport).mockResolvedValue(
      import_svc.ImportResult.createFrom({
        total: 1,
        success: 1,
        skipped: 0,
        failed: 0,
        items: [import_svc.ImportItemResult.createFrom({ name: "new-host", status: "imported", assetId: 10 })],
      })
    );
  });

  it("renders username@host:port, auth chip, warning tooltip button, and vault passphrase when hasVault is true", () => {
    renderDialog({
      envelope: buildEnvelope(
        [
          {
            name: "prod-web",
            host: "10.0.0.10",
            port: 2222,
            username: "deploy",
            authType: "key",
            warning: "ProxyJump target not found",
          },
        ],
        { sourceId: "tabby", hasVault: true }
      ),
    });

    expect(screen.getByText("deploy@10.0.0.10:2222")).toBeInTheDocument();
    expect(screen.getByText("import.auth.key")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ProxyJump target not found" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("import.vaultPassphrase")).toBeInTheDocument();
  });

  it("shows the import result even when refreshing the asset list fails afterwards", async () => {
    const user = userEvent.setup();
    refreshMock.mockRejectedValueOnce(new Error("list assets failed"));

    renderDialog();
    await user.click(screen.getByRole("button", { name: /import\.confirmImport/ }));

    expect(await screen.findByTestId("import-result-step")).toBeInTheDocument();
    expect(screen.getByTestId("import-result-success")).toHaveTextContent("1");
  });

  it("transitions to an in-dialog result view with collapsible details and resets cleanly on next envelope", async () => {
    const user = userEvent.setup();
    vi.mocked(ExecuteImport).mockResolvedValueOnce(
      import_svc.ImportResult.createFrom({
        total: 3,
        success: 1,
        skipped: 1,
        failed: 1,
        items: [
          import_svc.ImportItemResult.createFrom({ name: "new-host", status: "imported", assetId: 1 }),
          import_svc.ImportItemResult.createFrom({ name: "dup-host", status: "skipped", reason: "already exists" }),
          import_svc.ImportItemResult.createFrom({ name: "bad-host", status: "failed", reason: "empty host" }),
        ],
      })
    );

    const { rerender, props } = renderDialog();
    await user.click(screen.getByRole("button", { name: /import\.confirmImport/ }));

    expect(await screen.findByTestId("import-result-step")).toBeInTheDocument();
    expect(screen.getByTestId("import-result-success")).toHaveTextContent("1");
    expect(screen.getByTestId("import-result-skipped")).toHaveTextContent("1");
    expect(screen.getByTestId("import-result-failed")).toHaveTextContent("1");
    // Auto-expanded because skipped/failed > 0
    expect(screen.getByText("dup-host")).toBeInTheDocument();
    expect(screen.getByText("already exists")).toBeInTheDocument();
    expect(screen.getByText("bad-host")).toBeInTheDocument();
    expect(screen.getByText("empty host")).toBeInTheDocument();

    // Closing after execution must NOT call CancelImportSession
    await user.click(screen.getByRole("button", { name: "action.close" }));
    expect(CancelImportSession).not.toHaveBeenCalled();

    // Opening with a new envelope must reset importResult back to preview step
    const nextEnvelope = buildEnvelope([{ name: "fresh-host", host: "3.3.3.3" }], { sessionId: "sess-2" });
    rerender(
      <TooltipProvider>
        <ImportDialog {...props} open={true} envelope={nextEnvelope} />
      </TooltipProvider>
    );
    expect(screen.getByTestId("import-preview-step")).toBeInTheDocument();
    expect(screen.getByText("fresh-host")).toBeInTheDocument();
    expect(screen.queryByTestId("import-result-step")).not.toBeInTheDocument();
  });

  it("calls CancelImportSession when closed before executing import", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderDialog({ onOpenChange, envelope: buildEnvelope([{ name: "a", host: "1.1.1.1" }], { sessionId: "sess-99" }) });

    await user.click(screen.getByRole("button", { name: "action.cancel" }));

    expect(CancelImportSession).toHaveBeenCalledWith("sess-99");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("disables existing items under skip policy and unlocks them when switching to overwrite or duplicate", async () => {
    const user = userEvent.setup();
    renderDialog({
      envelope: buildEnvelope([
        { name: "new-host", host: "10.0.0.1", exists: false },
        { name: "existing-host", host: "10.0.0.2", exists: true },
      ]),
    });

    const newCb = screen.getByRole("checkbox", { name: "new-host" });
    const existingCb = screen.getByRole("checkbox", { name: "existing-host" });

    // Under default "skip" policy, existing item is unchecked & disabled
    expect(newCb).toBeChecked();
    expect(existingCb).not.toBeChecked();
    expect(existingCb).toBeDisabled();

    // Switch to "overwrite": existing item becomes enabled and can be selected via Select conflicts
    await user.click(screen.getByTestId("import-policy-overwrite"));
    expect(existingCb).not.toBeDisabled();
    await user.click(screen.getByRole("button", { name: "import.selectConflicts" }));
    expect(existingCb).toBeChecked();

    // Switch back to "skip": existing item is automatically unchecked & disabled again
    await user.click(screen.getByTestId("import-policy-skip"));
    expect(existingCb).not.toBeChecked();
    expect(existingCb).toBeDisabled();

    // Switch to "duplicate", select conflicts, and execute
    await user.click(screen.getByTestId("import-policy-duplicate"));
    await user.click(screen.getByRole("button", { name: "import.selectConflicts" }));
    await user.click(screen.getByRole("button", { name: /import\.confirmImport/ }));

    await waitFor(() =>
      expect(ExecuteImport).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          selectedIndexes: [0, 1],
          conflictPolicy: "duplicate",
          targetGroupId: 0,
        })
      )
    );
  });

  it("never selects invalid preview items through defaults, select all, group, or item controls", async () => {
    const user = userEvent.setup();
    renderDialog({
      envelope: buildEnvelope([
        { name: "valid-host", host: "10.0.0.1", groupId: "prod" },
        { name: "invalid-host", host: "10.0.0.2", groupId: "prod", reason: "端口无效" },
      ]),
    });

    const validCheckbox = screen.getByRole("checkbox", { name: "valid-host" });
    const invalidCheckbox = screen.getByRole("checkbox", { name: "invalid-host" });
    const groupCheckbox = screen.getByRole("checkbox", { name: "prod" });
    const importButton = screen.getByRole("button", { name: /import\.confirmImport/ });

    expect(validCheckbox).toBeChecked();
    expect(invalidCheckbox).not.toBeChecked();
    expect(invalidCheckbox).toBeDisabled();
    expect(importButton).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "import.selectAll" }));
    expect(validCheckbox).toBeChecked();
    expect(invalidCheckbox).not.toBeChecked();

    await user.click(validCheckbox);
    expect(importButton).toBeDisabled();
    await user.click(groupCheckbox);
    expect(validCheckbox).toBeChecked();
    expect(invalidCheckbox).not.toBeChecked();

    await user.click(importButton);
    await waitFor(() =>
      expect(ExecuteImport).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          selectedIndexes: [0],
          passphrase: "",
          conflictPolicy: "skip",
          targetGroupId: 0,
        })
      )
    );
  });

  it("keeps an all-invalid group unchecked and disabled with no indeterminate state", async () => {
    const user = userEvent.setup();
    renderDialog({
      envelope: buildEnvelope([
        { name: "bad-a", host: "1.1.1.1", groupId: "empty", reason: "缺少用户名" },
        { name: "bad-b", host: "1.1.1.2", groupId: "empty", reason: "端口无效" },
      ]),
    });

    const groupCheckbox = screen.getByRole("checkbox", { name: "empty" });
    const importButton = screen.getByRole("button", { name: /import\.confirmImport/ });

    expect(groupCheckbox).toHaveAttribute("data-state", "unchecked");
    expect(groupCheckbox).toBeDisabled();
    expect(importButton).toBeDisabled();

    await user.click(groupCheckbox);
    expect(groupCheckbox).toHaveAttribute("data-state", "unchecked");
    expect(ExecuteImport).not.toHaveBeenCalled();
  });

  it("filters items by keyword search and shows empty states for empty preview or empty search", async () => {
    const user = userEvent.setup();
    renderDialog({
      envelope: buildEnvelope([
        { name: "alpha-db", host: "10.0.1.1", username: "admin" },
        { name: "beta-web", host: "10.0.2.2", username: "deploy" },
      ]),
    });

    const searchInput = screen.getByTestId("import-preview-search");
    await user.type(searchInput, "deploy");
    expect(screen.queryByText("alpha-db")).not.toBeInTheDocument();
    expect(screen.getByText("beta-web")).toBeInTheDocument();

    await user.clear(searchInput);
    await user.type(searchInput, "no-match-xyz");
    expect(screen.getByTestId("import-preview-empty-search")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "import.clearSearch" }));
    expect(screen.getByText("alpha-db")).toBeInTheDocument();
  });

  it("shows a proper empty state when preview contains no items", () => {
    renderDialog({ envelope: buildEnvelope([]) });
    expect(screen.getByTestId("import-preview-empty")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /import\.confirmImport/ })).toBeDisabled();
  });
});
