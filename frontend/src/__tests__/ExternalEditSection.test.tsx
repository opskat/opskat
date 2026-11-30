import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExternalEditSection } from "../components/settings/ExternalEditSection";
import {
  builtInEditorID,
  getExternalEditSettings,
  saveExternalEditSettings,
  selectExternalEditorExecutable,
  selectExternalEditWorkspaceRoot,
} from "../lib/externalEditApi";

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: toastSuccess,
    error: toastError,
  },
}));

// 只替换 IPC 调用，builtInEditorID 等常量沿用真实模块，避免测试自己伪造内置编辑器的 ID。
vi.mock("../lib/externalEditApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/externalEditApi")>()),
  getExternalEditSettings: vi.fn(),
  saveExternalEditSettings: vi.fn(),
  selectExternalEditorExecutable: vi.fn(),
  selectExternalEditWorkspaceRoot: vi.fn(),
}));

const builtInEditor = {
  id: "system-text",
  name: "System Text Editor",
  path: "/bin/editor",
  args: [],
  builtIn: true,
  available: true,
  default: false,
};

function makeSettings(overrides: Partial<Awaited<ReturnType<typeof getExternalEditSettings>>> = {}) {
  return {
    defaultEditorId: "system-text",
    workspaceRoot: "/tmp",
    cleanupRetentionDays: 7,
    maxReadFileSizeMB: 10,
    editors: [builtInEditor],
    customEditors: [],
    ...overrides,
  };
}

describe("ExternalEditSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getExternalEditSettings).mockResolvedValue(makeSettings());
    vi.mocked(saveExternalEditSettings).mockImplementation(async (input) =>
      makeSettings({
        defaultEditorId: input.defaultEditorId,
        workspaceRoot: input.workspaceRoot,
        cleanupRetentionDays: input.cleanupRetentionDays,
        maxReadFileSizeMB: input.maxReadFileSizeMB,
        editors: [
          { ...builtInEditor, default: input.defaultEditorId === builtInEditor.id },
          ...(input.customEditors || []).map((editor) => ({
            id: editor.id,
            name: editor.name,
            path: editor.path,
            args: editor.args || [],
            builtIn: false,
            available: true,
            default: input.defaultEditorId === editor.id,
          })),
        ],
        customEditors: input.customEditors || [],
      })
    );
    vi.mocked(selectExternalEditorExecutable).mockResolvedValue("/bin/custom-editor");
    vi.mocked(selectExternalEditWorkspaceRoot).mockResolvedValue("/tmp");
  });

  it("offers the always-available built-in editor as a default choice and explains its explicit save", async () => {
    vi.mocked(getExternalEditSettings).mockResolvedValueOnce(
      makeSettings({
        editors: [
          {
            id: builtInEditorID,
            name: "Built-in Editor",
            path: "",
            args: [],
            builtIn: true,
            available: true,
            default: false,
          },
          builtInEditor,
        ],
      })
    );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    expect(await screen.findByText("externalEdit.settings.builtInEditorHint")).toBeInTheDocument();

    await user.click(screen.getByRole("combobox"));
    const option = await screen.findByRole("option", { name: "externalEdit.settings.builtInEditorName" });
    expect(option).not.toHaveAttribute("aria-disabled", "true");

    await user.click(option);
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => {
      expect(saveExternalEditSettings).toHaveBeenCalledWith(
        expect.objectContaining({ defaultEditorId: builtInEditorID })
      );
    });
  });

  it("uses an explicit dialog when editing one custom editor", async () => {
    vi.mocked(getExternalEditSettings).mockResolvedValueOnce(
      makeSettings({
        editors: [
          { ...builtInEditor, default: false },
          {
            id: "custom-1",
            name: "VS Code",
            path: "/bin/code",
            args: ["--wait"],
            builtIn: false,
            available: true,
            default: true,
          },
        ],
        customEditors: [{ id: "custom-1", name: "VS Code", path: "/bin/code", args: ["--wait"] }],
        defaultEditorId: "custom-1",
      })
    );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    expect(await screen.findByRole("button", { name: "action.edit" })).toBeInTheDocument();
    expect(screen.queryByDisplayValue("/bin/code")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "action.edit" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("VS Code")).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("/bin/code")).toBeInTheDocument();
  });

  it("adds a custom editor via a dedicated dialog and saves it", async () => {
    const user = userEvent.setup();
    render(<ExternalEditSection />);

    expect(await screen.findByText("externalEdit.settings.emptyCustomEditors")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "externalEdit.settings.addEditor" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("asset.name"), "Custom Vim");
    await user.type(within(dialog).getByLabelText("externalEdit.settings.editorPath"), "/bin/vim");
    await user.type(within(dialog).getByLabelText("externalEdit.settings.editorArgs"), "--clean");
    await user.click(within(dialog).getByRole("button", { name: "action.add" }));
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => {
      expect(saveExternalEditSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanupRetentionDays: 7,
          maxReadFileSizeMB: 10,
          customEditors: [
            expect.objectContaining({
              name: "Custom Vim",
              path: "/bin/vim",
              args: ["--clean"],
            }),
          ],
        })
      );
    });
  });

  it("falls back to a built-in default editor after deleting the default custom editor", async () => {
    vi.mocked(getExternalEditSettings).mockResolvedValueOnce(
      makeSettings({
        editors: [
          { ...builtInEditor, default: false },
          {
            id: "custom-1",
            name: "VS Code",
            path: "/bin/code",
            args: ["--wait"],
            builtIn: false,
            available: true,
            default: true,
          },
        ],
        customEditors: [{ id: "custom-1", name: "VS Code", path: "/bin/code", args: ["--wait"] }],
        defaultEditorId: "custom-1",
      })
    );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    expect(await screen.findByRole("button", { name: "action.delete" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "action.delete" }));
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => {
      expect(saveExternalEditSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultEditorId: "system-text",
          cleanupRetentionDays: 7,
          maxReadFileSizeMB: 10,
          customEditors: [],
        })
      );
    });
  });

  it("saves cleanup retention days with the settings snapshot", async () => {
    const user = userEvent.setup();
    render(<ExternalEditSection />);

    const retentionInput = await screen.findByLabelText("externalEdit.settings.cleanupRetentionDays");
    await user.clear(retentionInput);
    await user.type(retentionInput, "14");
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => {
      expect(saveExternalEditSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanupRetentionDays: 14,
          maxReadFileSizeMB: 10,
        })
      );
    });
  });

  it("loads and saves max read file size in MB", async () => {
    vi.mocked(getExternalEditSettings).mockResolvedValueOnce(
      makeSettings({
        maxReadFileSizeMB: 32,
      })
    );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    const input = await screen.findByLabelText("externalEdit.settings.maxReadFileSizeMB");
    expect(input).toHaveValue(32);
    await user.clear(input);
    await user.type(input, "64");
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => {
      expect(saveExternalEditSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          maxReadFileSizeMB: 64,
        })
      );
    });
  });

  it("groups default editors into built-in, detected, and custom sections while hiding unavailable presets", async () => {
    vi.mocked(getExternalEditSettings).mockResolvedValueOnce(
      makeSettings({
        defaultEditorId: "cursor",
        editors: [
          {
            id: builtInEditorID,
            name: "Built-in Editor",
            path: "",
            args: [],
            builtIn: true,
            available: true,
            default: false,
          },
          {
            id: "vscode",
            name: "VS Code",
            path: "D:\\app\\Microsoft VS Code\\Code.exe",
            args: [],
            builtIn: true,
            available: true,
            default: false,
          },
          {
            id: "cursor",
            name: "Cursor",
            path: "",
            args: [],
            builtIn: true,
            available: false,
            default: true,
          },
          builtInEditor,
          {
            id: "custom-1",
            name: "My Vim",
            path: "/usr/bin/vim",
            args: [],
            builtIn: false,
            available: true,
            default: false,
          },
          {
            id: "custom-2",
            name: "Broken Editor",
            path: "/missing/editor",
            args: [],
            builtIn: false,
            available: false,
            default: false,
          },
        ],
        customEditors: [
          { id: "custom-1", name: "My Vim", path: "/usr/bin/vim", args: [] },
          { id: "custom-2", name: "Broken Editor", path: "/missing/editor", args: [] },
        ],
      })
    );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    // Loaded defaultEditorId ("cursor") is unavailable, so it should prefer the highest-priority available external editor ("VS Code") over built-in.
    await waitFor(() => expect(screen.getByRole("combobox")).toHaveTextContent("VS Code"));

    await user.click(screen.getByRole("combobox"));

    expect(await screen.findByText("externalEdit.settings.groupBuiltIn")).toBeInTheDocument();
    expect(screen.getByText("externalEdit.settings.groupDetected")).toBeInTheDocument();
    expect(screen.getByText("externalEdit.settings.groupCustom")).toBeInTheDocument();

    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "externalEdit.settings.builtInEditorName",
      "VS Code",
      "System Text Editor",
      "My Vim",
      "Broken Editor",
    ]);
    expect(screen.queryByRole("option", { name: "Cursor" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Broken Editor" })).toHaveAttribute("aria-disabled", "true");
  });

  it("refreshes detected editors without clobbering unsaved form inputs", async () => {
    vi.mocked(getExternalEditSettings)
      .mockResolvedValueOnce(
        makeSettings({
          defaultEditorId: "system-text",
          workspaceRoot: "/tmp",
          cleanupRetentionDays: 7,
          maxReadFileSizeMB: 10,
          editors: [
            {
              id: builtInEditorID,
              name: "Built-in Editor",
              path: "",
              args: [],
              builtIn: true,
              available: true,
              default: false,
            },
            { ...builtInEditor, default: true },
          ],
          customEditors: [],
        })
      )
      .mockResolvedValueOnce(
        makeSettings({
          defaultEditorId: "system-text",
          workspaceRoot: "/tmp",
          cleanupRetentionDays: 7,
          maxReadFileSizeMB: 10,
          editors: [
            {
              id: builtInEditorID,
              name: "Built-in Editor",
              path: "",
              args: [],
              builtIn: true,
              available: true,
              default: false,
            },
            {
              id: "zed",
              name: "Zed",
              path: "/usr/local/bin/zed",
              args: [],
              builtIn: true,
              available: true,
              default: false,
            },
            { ...builtInEditor, default: true },
          ],
          customEditors: [],
        })
      );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    const workspaceInput = await screen.findByLabelText("externalEdit.settings.workspaceRoot");
    await user.clear(workspaceInput);
    await user.type(workspaceInput, "/custom/workspace");

    const retentionInput = screen.getByLabelText("externalEdit.settings.cleanupRetentionDays");
    await user.clear(retentionInput);
    await user.type(retentionInput, "21");

    const maxSizeInput = screen.getByLabelText("externalEdit.settings.maxReadFileSizeMB");
    await user.clear(maxSizeInput);
    await user.type(maxSizeInput, "64");

    await user.click(screen.getByRole("button", { name: "externalEdit.settings.addEditor" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("asset.name"), "Local Nano");
    await user.type(within(dialog).getByLabelText("externalEdit.settings.editorPath"), "/usr/bin/nano");
    await user.click(within(dialog).getByRole("button", { name: "action.add" }));

    await user.click(screen.getByRole("button", { name: "externalEdit.settings.refreshEditors" }));

    await waitFor(() => expect(getExternalEditSettings).toHaveBeenCalledTimes(2));
    expect(toastSuccess).toHaveBeenCalledWith("externalEdit.settings.editorsRefreshed", { position: "top-center" });

    expect(workspaceInput).toHaveValue("/custom/workspace");
    expect(retentionInput).toHaveValue(21);
    expect(maxSizeInput).toHaveValue(64);
    expect(screen.getByText("Local Nano")).toBeInTheDocument();

    await user.click(screen.getByRole("combobox"));
    expect(await screen.findByRole("option", { name: "Zed" })).toBeInTheDocument();
  });

  it("displays the selected editor path and shows the auto-save-on-blur hint only when flagged", async () => {
    vi.mocked(getExternalEditSettings).mockResolvedValueOnce(
      makeSettings({
        defaultEditorId: "vscode",
        editors: [
          {
            id: builtInEditorID,
            name: "Built-in Editor",
            path: "",
            args: [],
            builtIn: true,
            available: true,
            default: false,
          },
          {
            id: "vscode",
            name: "VS Code",
            path: "D:\\app\\Microsoft VS Code\\Code.exe",
            args: [],
            builtIn: true,
            available: true,
            default: true,
          },
          {
            id: "jetbrains-idea",
            name: "IntelliJ IDEA",
            path: "D:\\app\\IDEA\\bin\\idea64.exe",
            args: [],
            builtIn: true,
            available: true,
            default: false,
            autoSaveOnBlur: true,
          },
        ],
      })
    );

    const user = userEvent.setup();
    render(<ExternalEditSection />);

    const pathDisplay = await screen.findByTestId("external-edit-selected-path");
    expect(pathDisplay).toHaveTextContent("D:\\app\\Microsoft VS Code\\Code.exe");
    expect(pathDisplay).toHaveAttribute("title", "D:\\app\\Microsoft VS Code\\Code.exe");
    expect(screen.queryByDisplayValue("D:\\app\\Microsoft VS Code\\Code.exe")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-autosave-hint")).not.toBeInTheDocument();

    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "IntelliJ IDEA" }));

    expect(screen.getByTestId("external-edit-selected-path")).toHaveTextContent("D:\\app\\IDEA\\bin\\idea64.exe");
    expect(screen.getByTestId("external-edit-autosave-hint")).toHaveTextContent(
      "externalEdit.settings.autoSaveOnBlurHint"
    );

    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "externalEdit.settings.builtInEditorName" }));

    expect(screen.queryByTestId("external-edit-selected-path")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-autosave-hint")).not.toBeInTheDocument();
  });

  it("preserves spaces and quoted arguments in the custom editor launch args input", async () => {
    const user = userEvent.setup();
    render(<ExternalEditSection />);

    expect(await screen.findByText("externalEdit.settings.emptyCustomEditors")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "externalEdit.settings.addEditor" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("asset.name"), "Code");
    await user.type(within(dialog).getByLabelText("externalEdit.settings.editorPath"), "/bin/code");
    const argsInput = within(dialog).getByLabelText("externalEdit.settings.editorArgs");
    await user.type(argsInput, "--wait -n \"C:\\My App\" 'a b'");

    expect(argsInput).toHaveValue("--wait -n \"C:\\My App\" 'a b'");

    await user.click(within(dialog).getByRole("button", { name: "action.add" }));
    await user.click(screen.getByRole("button", { name: "action.save" }));

    await waitFor(() => {
      expect(saveExternalEditSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          customEditors: [
            expect.objectContaining({
              name: "Code",
              path: "/bin/code",
              args: ["--wait", "-n", "C:\\My App", "a b"],
            }),
          ],
        })
      );
    });

    await user.click(screen.getByRole("button", { name: "action.edit" }));
    const editDialog = await screen.findByRole("dialog");
    expect(within(editDialog).getByLabelText("externalEdit.settings.editorArgs")).toHaveValue(
      '--wait -n "C:\\My App" "a b"'
    );
  });
});

describe("built-in editor id", () => {
  it("matches the backend editor id", () => {
    // 后端按这个 ID 决定“不拉起外部进程、走显式保存”，前端按它决定去向与标签；
    // 两侧是独立来源，任一侧改名都会让内置编辑器在界面上退化成一条普通外部编辑器条目。
    const goSource = fs.readFileSync(
      path.resolve(process.cwd(), "../internal/service/external_edit_svc/types.go"),
      "utf8"
    );
    const goValue = /builtInEditorID\s*=\s*"([^"]+)"/.exec(goSource)?.[1];
    expect(goValue).toBe(builtInEditorID);
  });
});
