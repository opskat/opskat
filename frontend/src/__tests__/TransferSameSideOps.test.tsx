import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { getExternalEditSettings, openExternalEdit } from "@/lib/externalEditApi";
import { TransferTabPanel } from "@/components/transfer/TransferTabPanel";
import { ossProvider } from "@/components/transfer/providers/ossProvider";
import { PermissionDialog } from "@/components/terminal/file-manager/PermissionDialog";
import { PropertiesDialog } from "@/components/terminal/file-manager/PropertiesDialog";
import { useTabStore } from "@/stores/tabStore";
import { useAssetStore } from "@/stores/assetStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { openTransferTab, __resetTransferStoreForTest } from "@/stores/transferStore";
import { asset_entity, localfs_svc, oss_svc, sftp_svc, ssh } from "../../wailsjs/go/models";
import {
  DisconnectSSH,
  OpenTransferSession,
  SFTPApplyPermissions,
  SFTPCreateFile,
  SFTPDelete,
  SFTPGetwd,
  SFTPListDir,
  SFTPMkdir,
  SFTPPaste,
  SFTPProperties,
  SFTPRename,
  SFTPStatTargets,
} from "../../wailsjs/go/ssh/SSH";
import {
  ApplyPermissions as LocalApplyPermissions,
  Capabilities as LocalCapabilities,
  Copy as LocalCopy,
  CreateFile as LocalCreateFile,
  HomeDir,
  ListDir,
  Mkdir as LocalMkdir,
  Move as LocalMove,
  OpenDefault as LocalOpenDefault,
  Properties as LocalProperties,
  Rename as LocalRename,
  Reveal as LocalReveal,
  StatTargets as LocalStatTargets,
  Trash as LocalTrash,
} from "../../wailsjs/go/localfs/LocalFS";
import {
  OSSCopyObject,
  OSSCreateFolder,
  OSSListBuckets,
  OSSListObjects,
  OSSMoveObject,
  OSSPresignGet,
  OSSRemoveObject,
  OSSRemoveObjects,
  OSSStatObject,
} from "../../wailsjs/go/oss/OSS";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock("@/lib/notify", () => ({
  notifySuccess: vi.fn(),
  notifyCopied: vi.fn(),
}));

vi.mock("@/lib/externalEditApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/externalEditApi")>();
  return {
    ...actual,
    getExternalEditSettings: vi.fn(),
    openExternalEdit: vi.fn(),
  };
});

vi.mock("../../wailsjs/go/ssh/SSH", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wailsjs/go/ssh/SSH")>();
  return {
    ...actual,
    OpenTransferSession: vi.fn(),
    DisconnectSSH: vi.fn(),
    SFTPGetwd: vi.fn(),
    SFTPListDir: vi.fn(),
    SFTPMkdir: vi.fn(),
    SFTPCreateFile: vi.fn(),
    SFTPRename: vi.fn(),
    SFTPDelete: vi.fn(),
    SFTPPaste: vi.fn(),
    SFTPStatTargets: vi.fn(),
    SFTPProperties: vi.fn(),
    SFTPApplyPermissions: vi.fn(),
  };
});

vi.mock("../../wailsjs/go/localfs/LocalFS", () => ({
  HomeDir: vi.fn(),
  ListDir: vi.fn(),
  Mkdir: vi.fn(),
  CreateFile: vi.fn(),
  Rename: vi.fn(),
  Copy: vi.fn(),
  Move: vi.fn(),
  StatTargets: vi.fn(),
  ApplyPermissions: vi.fn(),
  Properties: vi.fn(),
  Capabilities: vi.fn(),
  Trash: vi.fn(),
  OpenDefault: vi.fn(),
  Reveal: vi.fn(),
}));

vi.mock("../../wailsjs/go/oss/OSS", () => ({
  OSSListBuckets: vi.fn(),
  OSSListObjects: vi.fn(),
  OSSCreateFolder: vi.fn(),
  OSSRemoveObject: vi.fn(),
  OSSRemoveObjects: vi.fn(),
  OSSCopyObject: vi.fn(),
  OSSMoveObject: vi.fn(),
  OSSPresignGet: vi.fn(),
  OSSStatObject: vi.fn(),
}));

vi.mock("../../wailsjs/runtime/runtime", () => ({
  EventsOn: vi.fn(() => () => undefined),
  EventsOff: vi.fn(),
  OnFileDrop: vi.fn(),
  OnFileDropOff: vi.fn(),
}));

class MockResizeObserver implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeAsset(id: number, name: string, type: string): asset_entity.Asset {
  return asset_entity.Asset.createFrom({
    ID: id,
    Name: name,
    Type: type,
    Config: "{}",
  });
}

function setupBasicLocalAndSSH() {
  useAssetStore.setState({
    assets: [makeAsset(1, "prod-ssh", "ssh"), makeAsset(2, "cdn-oss", "oss")],
    initialized: true,
  });
  vi.mocked(LocalCapabilities).mockResolvedValue(localfs_svc.Capabilities.createFrom({ permissions: true }));
  vi.mocked(HomeDir).mockResolvedValue("/Users/demo");
  vi.mocked(ListDir).mockResolvedValue([
    localfs_svc.FileEntry.createFrom({ name: "docs", isDir: true, size: 0, modTime: 1700000000 }),
    localfs_svc.FileEntry.createFrom({ name: "readme.md", isDir: false, size: 120, modTime: 1700000001 }),
    localfs_svc.FileEntry.createFrom({ name: "other.txt", isDir: false, size: 50, modTime: 1700000002 }),
  ]);
  vi.mocked(OpenTransferSession).mockResolvedValue(
    ssh.TransferSessionInfo.createFrom({ sessionId: "xfer-1", reused: false })
  );
  vi.mocked(SFTPGetwd).mockResolvedValue("/srv");
  vi.mocked(SFTPListDir).mockResolvedValue([
    sftp_svc.FileEntry.createFrom({ name: "app", isDir: true, size: 0, modTime: 1700000000, mode: 0o755 }),
    sftp_svc.FileEntry.createFrom({ name: "config.yaml", isDir: false, size: 256, modTime: 1700000005, mode: 0o644 }),
  ]);
}

describe("TransferTabPanel same-side operations & SSH permissions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    globalThis.ResizeObserver = MockResizeObserver;
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAssetStore.setState({ assets: [], initialized: true });
    useTerminalStore.setState({ tabData: {} });
    __resetTransferStoreForTest();
    vi.mocked(DisconnectSSH).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it("renders SSH permission column in rwx format from FileEntry.mode", async () => {
    setupBasicLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    await waitFor(() => {
      expect(within(rightPane).getByText("drwxr-xr-x")).toBeInTheDocument();
      expect(within(rightPane).getByText("-rw-r--r--")).toBeInTheDocument();
    });
  });

  it("hides permission menu item on Windows local source (capabilities.permissions=false)", async () => {
    setupBasicLocalAndSSH();
    vi.mocked(LocalCapabilities).mockResolvedValue(localfs_svc.Capabilities.createFrom({ permissions: false }));

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const row = await within(leftPane).findByText("readme.md");
    fireEvent.contextMenu(row);

    const menu = await screen.findByTestId("transfer-context-menu");
    expect(within(menu).getByTestId("transfer-ctx-openDefault")).toBeInTheDocument();
    expect(within(menu).getByTestId("transfer-ctx-reveal")).toBeInTheDocument();
    expect(within(menu).getByTestId("transfer-ctx-delete")).toBeInTheDocument();
    expect(within(menu).queryByTestId("transfer-ctx-permission")).not.toBeInTheDocument();
  });

  it("shows only open action on OSS bucket layer and hides file-only actions inside bucket", async () => {
    useAssetStore.setState({ assets: [makeAsset(2, "cdn-oss", "oss")] });
    vi.mocked(LocalCapabilities).mockResolvedValue(localfs_svc.Capabilities.createFrom({ permissions: true }));
    vi.mocked(HomeDir).mockResolvedValue("/Users/demo");
    vi.mocked(ListDir).mockResolvedValue([]);
    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "my-bucket", creationDate: 1700000000 }),
    ]);

    const tabId = openTransferTab({ assetId: 2, assetName: "cdn-oss", assetType: "oss" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    const rightTable = await within(rightPane).findByTestId("transfer-file-table-area");
    const bucketRow = await within(rightTable).findByText("my-bucket");
    fireEvent.contextMenu(bucketRow);

    const menu = await screen.findByTestId("transfer-context-menu");
    expect(within(menu).getByTestId("transfer-ctx-open")).toBeInTheDocument();
    expect(within(menu).queryByTestId("transfer-ctx-rename")).not.toBeInTheDocument();
    expect(within(menu).queryByTestId("transfer-ctx-delete")).not.toBeInTheDocument();
    expect(within(menu).queryByTestId("transfer-ctx-paste")).not.toBeInTheDocument();

    // 进入 bucket 后检查对象右键菜单
    vi.mocked(OSSListObjects).mockResolvedValue(
      oss_svc.ListObjectsResult.createFrom({
        prefixes: [],
        objects: [
          oss_svc.ObjectItem.createFrom({
            key: "photo.png",
            size: 1024,
            lastModified: 1700000000,
            storageClass: "STANDARD",
            isPrefix: false,
          }),
        ],
        isTruncated: false,
        nextContinuationToken: "",
      })
    );
    fireEvent.click(within(menu).getByTestId("transfer-ctx-open"));

    const objRow = await within(rightPane).findByText("photo.png");
    fireEvent.contextMenu(objRow);
    const objMenu = await screen.findByTestId("transfer-context-menu");
    expect(within(objMenu).getByTestId("transfer-ctx-copyLink")).toBeInTheDocument();
    expect(within(objMenu).getByTestId("transfer-ctx-properties")).toBeInTheDocument();
    expect(within(objMenu).getByTestId("transfer-ctx-delete")).toBeInTheDocument();
    expect(within(objMenu).queryByTestId("transfer-ctx-newFile")).not.toBeInTheDocument();
    expect(within(objMenu).queryByTestId("transfer-ctx-permission")).not.toBeInTheDocument();

    vi.mocked(OSSPresignGet).mockResolvedValue("https://cdn.example/photo.png?sig=1");
    fireEvent.click(within(objMenu).getByTestId("transfer-ctx-copyLink"));
    await waitFor(() => {
      expect(OSSPresignGet).toHaveBeenCalledWith({
        assetId: 2,
        bucket: "my-bucket",
        key: "photo.png",
        expirySecs: 3600,
      });
    });
  });

  it("local delete calls LocalFS.Trash and reports per-item error without calling permanent delete", async () => {
    setupBasicLocalAndSSH();
    vi.mocked(LocalTrash).mockResolvedValue([
      localfs_svc.TrashItemResult.createFrom({ path: "/Users/demo/readme.md", error: "volume does not support trash" }),
    ]);

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const row = await within(leftPane).findByText("readme.md");
    fireEvent.contextMenu(row);

    const menu = await screen.findByTestId("transfer-context-menu");
    fireEvent.click(within(menu).getByTestId("transfer-ctx-delete"));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("transfer.confirm.trashSingle");
    fireEvent.click(within(dialog).getByRole("button", { name: "transfer.confirm.trashConfirm" }));

    await waitFor(() => {
      expect(LocalTrash).toHaveBeenCalledWith(["/Users/demo/readme.md"]);
      expect(toast.error).toHaveBeenCalled();
    });
    expect(SFTPDelete).not.toHaveBeenCalled();
  });

  it("SSH delete shows permanent delete warning and calls SFTPDelete", async () => {
    setupBasicLocalAndSSH();
    vi.mocked(SFTPDelete).mockResolvedValue(undefined);

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    const row = await within(rightPane).findByText("config.yaml");
    fireEvent.contextMenu(row);

    const menu = await screen.findByTestId("transfer-context-menu");
    fireEvent.click(within(menu).getByTestId("transfer-ctx-delete"));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("transfer.confirm.deleteSSHSingle");
    fireEvent.click(within(dialog).getByRole("button", { name: "transfer.confirm.deleteConfirm" }));

    await waitFor(() => {
      expect(SFTPDelete).toHaveBeenCalledWith("xfer-1", "/srv/config.yaml", false);
    });
  });

  it("inline rename rejects duplicate name and keeps original name without calling Rename", async () => {
    setupBasicLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const row = await within(leftPane).findByText("readme.md");
    fireEvent.contextMenu(row);

    const menu = await screen.findByTestId("transfer-context-menu");
    fireEvent.click(within(menu).getByTestId("transfer-ctx-rename"));

    const input = await within(leftPane).findByTestId("transfer-inline-name-input");
    fireEvent.change(input, { target: { value: "other.txt" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
    expect(LocalRename).not.toHaveBeenCalled();
    expect(within(leftPane).getByText("readme.md")).toBeInTheDocument();
  });

  it("toolbar new folder button enters inline naming and calls LocalFS.Mkdir", async () => {
    setupBasicLocalAndSSH();
    vi.mocked(LocalMkdir).mockResolvedValue(undefined);

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await within(leftPane).findByText("readme.md");

    fireEvent.click(within(leftPane).getByTestId("transfer-new-folder-btn"));
    const input = await within(leftPane).findByTestId("transfer-inline-name-input");
    fireEvent.change(input, { target: { value: "new-dir" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(LocalMkdir).toHaveBeenCalledWith("/Users/demo/new-dir");
    });
  });

  it("same-side copy/paste resolves conflict via FileConflictDialog keepBoth (_copy)", async () => {
    setupBasicLocalAndSSH();
    vi.mocked(LocalStatTargets).mockResolvedValue([
      localfs_svc.TargetStat.createFrom({
        path: "/Users/demo/readme.md",
        exists: true,
        isDir: false,
        size: 120,
        modTime: 1700000001,
        keepBothPath: "/Users/demo/readme_copy.md",
      }),
    ]);
    vi.mocked(LocalCopy).mockResolvedValue(undefined);

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const row = await within(leftPane).findByText("readme.md");
    fireEvent.contextMenu(row);
    fireEvent.click(within(await screen.findByTestId("transfer-context-menu")).getByTestId("transfer-ctx-copy"));

    // 跨侧粘贴（右侧）现已支持，粘贴菜单项应可用
    const rightPane = screen.getByTestId("transfer-pane-right");
    const rightRow = await within(rightPane).findByText("config.yaml");
    fireEvent.contextMenu(rightRow);
    const rightMenu = await screen.findByTestId("transfer-context-menu");
    expect(within(rightMenu).getByTestId("transfer-ctx-paste")).not.toBeDisabled();

    // 同侧粘贴（左侧）触发冲突对话框并选择「保留两者」
    fireEvent.contextMenu(row);
    fireEvent.click(within(await screen.findByTestId("transfer-context-menu")).getByTestId("transfer-ctx-paste"));

    const keepBothBtn = await screen.findByRole("button", { name: "fileConflict.keepBoth" });
    fireEvent.click(keepBothBtn);

    await waitFor(() => {
      expect(LocalCopy).toHaveBeenCalledWith("/Users/demo/readme.md", "/Users/demo/readme_copy.md");
    });
  });

  it("OSS delete shows OSS permanent delete warning and calls OSSRemoveObject", async () => {
    useAssetStore.setState({ assets: [makeAsset(2, "cdn-oss", "oss")], initialized: true });
    vi.mocked(LocalCapabilities).mockResolvedValue(localfs_svc.Capabilities.createFrom({ permissions: true }));
    vi.mocked(HomeDir).mockResolvedValue("/Users/demo");
    vi.mocked(ListDir).mockResolvedValue([]);
    vi.mocked(OSSListObjects).mockResolvedValue(
      oss_svc.ListObjectsResult.createFrom({
        prefixes: [],
        objects: [
          oss_svc.ObjectItem.createFrom({
            key: "report.csv",
            size: 512,
            lastModified: 1700000000,
            storageClass: "STANDARD",
            isPrefix: false,
          }),
        ],
        isTruncated: false,
        nextContinuationToken: "",
      })
    );
    vi.mocked(OSSRemoveObject).mockResolvedValue(undefined);

    const tabId = openTransferTab({ assetId: 2, assetName: "cdn-oss", assetType: "oss", dir: "/my-bucket" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    const row = await within(rightPane).findByText("report.csv");
    fireEvent.contextMenu(row);

    const menu = await screen.findByTestId("transfer-context-menu");
    fireEvent.click(within(menu).getByTestId("transfer-ctx-delete"));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("transfer.confirm.deleteOSSSingle");
    fireEvent.click(within(dialog).getByRole("button", { name: "transfer.confirm.deleteConfirm" }));

    await waitFor(() => {
      expect(OSSRemoveObject).toHaveBeenCalledWith({ assetId: 2, bucket: "my-bucket", key: "report.csv" });
    });
  });

  it("keyboard shortcuts act only on active side and are suppressed during inline rename", async () => {
    setupBasicLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const root = screen.getByTestId("transfer-tab-root");
    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    const leftFile = await within(leftPane).findByText("readme.md");
    const rightFile = await within(rightPane).findByText("config.yaml");

    fireEvent.click(leftFile);
    fireEvent.click(rightFile); // activates right side & selects config.yaml
    fireEvent.mouseDown(leftPane); // switch active side back to left

    // F2 starts inline rename on left side only
    fireEvent.keyDown(root, { key: "F2" });
    const inlineInput = await within(leftPane).findByTestId("transfer-inline-name-input");
    expect(within(rightPane).queryByTestId("transfer-inline-name-input")).not.toBeInTheDocument();

    // Delete while typing in inline input must NOT open delete dialog
    fireEvent.keyDown(inlineInput, { key: "Delete" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    // Escape exits inline rename, then Delete opens local trash confirmation for left side
    fireEvent.keyDown(inlineInput, { key: "Escape" });
    fireEvent.keyDown(root, { key: "Delete" });
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("transfer.confirm.trashSingle");
  });

  it("PermissionDialog and PropertiesDialog support custom local data source", async () => {
    vi.mocked(LocalProperties).mockResolvedValue(
      localfs_svc.FileProperties.createFrom({
        path: "/Users/demo/readme.md",
        name: "readme.md",
        size: 120,
        isDir: false,
        modTime: 1700000001,
        mode: "0644",
        uid: 501,
        gid: 20,
      })
    );
    vi.mocked(LocalApplyPermissions).mockResolvedValue(undefined);

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const target = {
      path: "/Users/demo/readme.md",
      entry: { name: "readme.md", isDir: false },
    };

    const { unmount } = render(
      <PermissionDialog
        target={target}
        onClose={onClose}
        onSaved={onSaved}
        loadProperties={(p) => LocalProperties(p)}
        applyPermissions={(req) => LocalApplyPermissions(localfs_svc.PermissionApplyRequest.createFrom(req))}
      />
    );

    await waitFor(() => {
      expect(LocalProperties).toHaveBeenCalledWith("/Users/demo/readme.md");
    });

    fireEvent.click(screen.getByRole("button", { name: "action.ok" }));
    await waitFor(() => {
      expect(LocalApplyPermissions).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/Users/demo/readme.md", mode: "644" })
      );
    });
    expect(SFTPApplyPermissions).not.toHaveBeenCalled();
    unmount();

    render(<PropertiesDialog target={target} onClose={onClose} loadProperties={(p) => LocalProperties(p)} />);
    await waitFor(() => {
      expect(screen.getByText("/Users/demo/readme.md")).toBeInTheDocument();
      expect(screen.getByText("0644")).toBeInTheDocument();
    });
    expect(SFTPProperties).not.toHaveBeenCalled();
  });

  it("SSH source context menu exposes external editor and open-with submenu like FileManagerPanel", async () => {
    setupBasicLocalAndSSH();
    vi.mocked(getExternalEditSettings).mockResolvedValue({
      defaultEditorId: "builtin",
      editors: [
        { id: "builtin", name: "Built-in", available: true, default: true },
        { id: "vscode", name: "VS Code", available: true, default: false },
        { id: "zed", name: "Zed", available: true, default: false },
      ],
    } as Awaited<ReturnType<typeof getExternalEditSettings>>);
    vi.mocked(openExternalEdit).mockResolvedValue({
      id: "ext-1",
      assetName: "prod-ssh",
    } as Awaited<ReturnType<typeof openExternalEdit>>);

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    await waitFor(() => {
      expect(within(rightPane).getByText("config.yaml")).toBeInTheDocument();
    });

    // 右键 SSH 文件 -> 应有内置编辑、默认外部编辑器、打开方式子菜单
    fireEvent.contextMenu(within(rightPane).getByText("config.yaml").closest("tr")!);
    expect(screen.getByTestId("transfer-ctx-edit")).toBeInTheDocument();
    expect(screen.getByTestId("transfer-ctx-externalEdit")).toBeInTheDocument();
    expect(screen.getByTestId("transfer-ctx-openWith")).toBeInTheDocument();

    // 点击「使用外部编辑器打开」-> 解析默认外部编辑器并调用 openExternalEdit
    fireEvent.click(screen.getByTestId("transfer-ctx-externalEdit"));
    await waitFor(() => {
      expect(openExternalEdit).toHaveBeenCalledWith({
        assetId: 1,
        sessionId: "xfer-1",
        remotePath: "/srv/config.yaml",
        editorId: "vscode",
      });
    });

    // 再次右键 -> 展开「打开方式」子菜单并选择 Zed
    vi.mocked(openExternalEdit).mockClear();
    fireEvent.contextMenu(within(rightPane).getByText("config.yaml").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-openWith"));
    const zedBtn = await screen.findByTestId("transfer-ctx-openWith-editor-zed");
    fireEvent.click(zedBtn);
    await waitFor(() => {
      expect(openExternalEdit).toHaveBeenCalledWith({
        assetId: 1,
        sessionId: "xfer-1",
        remotePath: "/srv/config.yaml",
        editorId: "zed",
      });
    });
  });

  it("ossProvider rename and paste handle empty folders, clean up source folder markers, and detect prefix conflicts", async () => {
    const ossCtx = { source: { kind: "oss" as const, assetId: 2, assetName: "prod-oss" } };
    const emptyFolder = {
      path: "/data/empty-dir",
      name: "empty-dir",
      isDir: true,
      size: 0,
      modTime: 0,
      extra: "",
    };

    // 1. 空文件夹重命名：listAllKeysUnderPrefix 返回空数组，仍需建新前缀并删旧占位对象
    vi.mocked(OSSListObjects).mockResolvedValue({
      prefixes: [],
      objects: [],
      isTruncated: false,
      nextContinuationToken: "",
    } as never);
    vi.mocked(OSSCreateFolder).mockResolvedValue(undefined as never);
    vi.mocked(OSSRemoveObject).mockResolvedValue(undefined as never);

    await ossProvider.rename(ossCtx, emptyFolder, "renamed-dir");
    expect(OSSCreateFolder).toHaveBeenCalledWith({
      assetId: 2,
      bucket: "data",
      prefix: "renamed-dir/",
    });
    expect(OSSRemoveObject).toHaveBeenCalledWith({
      assetId: 2,
      bucket: "data",
      key: "empty-dir/",
    });

    // 2. 空文件夹复制粘贴：应在新目标建空前缀
    vi.mocked(OSSCreateFolder).mockClear();
    vi.mocked(OSSRemoveObject).mockClear();
    await ossProvider.pasteItems(ossCtx, "/data/sub", "copy", [
      { source: emptyFolder, targetPath: "/data/sub/empty-dir" },
    ]);
    expect(OSSCreateFolder).toHaveBeenCalledWith({
      assetId: 2,
      bucket: "data",
      prefix: "sub/empty-dir/",
    });
    expect(OSSRemoveObject).not.toHaveBeenCalled();

    // 3. statTargets 检测已存在的文件夹前缀冲突并跳过已被占用的 _copy 候选名
    vi.mocked(OSSListObjects)
      .mockResolvedValueOnce({
        prefixes: ["logs/"],
        objects: [],
        isTruncated: false,
        nextContinuationToken: "",
      } as never)
      .mockResolvedValueOnce({
        prefixes: [],
        objects: [],
        isTruncated: false,
        nextContinuationToken: "",
      } as never);

    const stats = await ossProvider.statTargets(ossCtx, ["/data/logs"]);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      path: "/data/logs",
      exists: true,
      isDir: true,
      keepBothPath: "/data/logs_copy",
    });
  });

  it("ossProvider statTargets detects folder prefix even when a lexicographically smaller sibling key fills maxKeys=1", async () => {
    const ossCtx = { source: { kind: "oss" as const, assetId: 2, assetName: "S3" }, sessionId: null };
    vi.mocked(OSSListObjects)
      // 第一次 prefix="report", maxKeys=1 命中字典序更小的 "report-old.txt"（'-' < '/'）
      .mockResolvedValueOnce({
        prefixes: [],
        objects: [{ key: "report-old.txt", size: 10, lastModified: 100, storageClass: "STANDARD", isPrefix: false }],
        isTruncated: true,
        nextContinuationToken: "tok",
      } as never)
      // 第二次按 "report/" 复核发现目录前缀存在
      .mockResolvedValueOnce({
        prefixes: [],
        objects: [{ key: "report/a.txt", size: 20, lastModified: 200, storageClass: "STANDARD", isPrefix: false }],
        isTruncated: false,
        nextContinuationToken: "",
      } as never)
      // 查 keepBoth 候选 "report_copy" 不存在
      .mockResolvedValueOnce({
        prefixes: [],
        objects: [],
        isTruncated: false,
        nextContinuationToken: "",
      } as never);

    const stats = await ossProvider.statTargets(ossCtx, ["/data/report"]);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      path: "/data/report",
      exists: true,
      isDir: true,
      keepBothPath: "/data/report_copy",
    });
  });

  it("ossProvider guards against same-path move data loss and copying/moving a prefix into its own subtree", async () => {
    const ossCtx = { source: { kind: "oss" as const, assetId: 2, assetName: "S3" }, sessionId: null };
    const fileEntry = {
      path: "/data/a.txt",
      name: "a.txt",
      isDir: false,
      size: 10,
      modTime: 100,
      extra: "STANDARD",
    };
    const dirEntry = {
      path: "/data/dir",
      name: "dir",
      isDir: true,
      size: 0,
      modTime: 0,
      extra: "",
    };

    vi.mocked(OSSMoveObject).mockClear();
    vi.mocked(OSSCopyObject).mockClear();

    // 1. 同路径 rename / cut paste 绝不能调用 OSSMoveObject（后端先 copy 再 remove 会永久删掉原对象）
    await ossProvider.rename(ossCtx, fileEntry, "a.txt");
    await ossProvider.pasteItems(ossCtx, "/data", "cut", [{ source: fileEntry, targetPath: "/data/a.txt" }]);
    expect(OSSMoveObject).not.toHaveBeenCalled();

    // 2. 不能把文件夹复制/移动到自身或其子目录
    await expect(
      ossProvider.pasteItems(ossCtx, "/data/dir/sub", "copy", [{ source: dirEntry, targetPath: "/data/dir/sub/dir" }])
    ).rejects.toThrow();
    expect(OSSCopyObject).not.toHaveBeenCalled();
  });
});

// Keep unused imports referenced so TS doesn't complain during RED
void [
  LocalCreateFile,
  LocalMove,
  LocalOpenDefault,
  LocalReveal,
  SFTPMkdir,
  SFTPCreateFile,
  SFTPRename,
  SFTPPaste,
  SFTPStatTargets,
  OSSCreateFolder,
  OSSRemoveObject,
  OSSRemoveObjects,
  OSSCopyObject,
  OSSMoveObject,
  OSSStatObject,
];
