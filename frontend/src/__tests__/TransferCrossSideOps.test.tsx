import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { TransferTabPanel } from "@/components/transfer/TransferTabPanel";
import { useTabStore } from "@/stores/tabStore";
import { useAssetStore } from "@/stores/assetStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { useSFTPStore } from "@/stores/sftpStore";
import { openTransferTab, useTransferStore, __resetTransferStoreForTest } from "@/stores/transferStore";
import { asset_entity, localfs_svc, oss_svc, sftp_svc, ssh } from "../../wailsjs/go/models";
import { DisconnectSSH, OpenTransferSession, SFTPGetwd, SFTPListDir, SFTPStatTargets } from "../../wailsjs/go/ssh/SSH";
import {
  Capabilities as LocalCapabilities,
  HomeDir,
  ListDir,
  Move as LocalMove,
  StatTargets as LocalStatTargets,
} from "../../wailsjs/go/localfs/LocalFS";
import { OSSListBuckets, OSSListObjects } from "../../wailsjs/go/oss/OSS";
import { CancelTransfer, StartTransfer } from "../../wailsjs/go/xfer/Xfer";
import { EventsOn, OnFileDrop } from "../../wailsjs/runtime/runtime";
import { resetTerminalFileDropCoordinatorForTest } from "@/components/terminal/terminalFileDropCoordinator";
import zhCN from "@/i18n/locales/zh-CN/common.json";

function lookupZh(key: string): string {
  const parts = key.split(".");
  let cur: unknown = zhCN;
  for (const part of parts) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof cur === "string" ? cur : key;
}

vi.mock("react-i18next", () => {
  const t = (key: string, opts?: Record<string, unknown>) => {
    let text = lookupZh(key);
    if (opts) {
      for (const [k, v] of Object.entries(opts)) {
        text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, "g"), String(v));
      }
    }
    return text;
  };
  const i18n = { language: "zh-CN", changeLanguage: vi.fn() };
  return {
    useTranslation: () => ({ t, i18n }),
    Trans: ({ i18nKey, children }: { i18nKey?: string; children?: React.ReactNode }) => i18nKey ?? children,
    initReactI18next: { type: "3rdParty", init: vi.fn() },
  };
});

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

vi.mock("../../wailsjs/go/ssh/SSH", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wailsjs/go/ssh/SSH")>();
  return {
    ...actual,
    OpenTransferSession: vi.fn(),
    DisconnectSSH: vi.fn(),
    SFTPGetwd: vi.fn(),
    SFTPListDir: vi.fn(),
    SFTPPaste: vi.fn(),
    SFTPStatTargets: vi.fn(),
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

vi.mock("../../wailsjs/go/xfer/Xfer", () => ({
  StartTransfer: vi.fn(),
  CancelTransfer: vi.fn(),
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

function emitProgress(transferId: string, payload: Record<string, unknown>) {
  const call = vi
    .mocked(EventsOn)
    .mock.calls.filter((c) => c[0] === `transfer:progress:${transferId}`)
    .at(-1);
  if (!call) {
    throw new Error(`No EventsOn listener registered for transfer:progress:${transferId}`);
  }
  act(() => {
    (call[1] as (ev: unknown) => void)({ transferId, ...payload });
  });
}

function setupLocalAndSSH() {
  useAssetStore.setState({
    assets: [makeAsset(1, "prod-ssh", "ssh"), makeAsset(2, "cdn-oss", "oss"), makeAsset(3, "backup-ssh", "ssh")],
    initialized: true,
  });

  vi.mocked(LocalCapabilities).mockResolvedValue(localfs_svc.Capabilities.createFrom({ permissions: true }));
  vi.mocked(HomeDir).mockResolvedValue("/Users/demo");
  vi.mocked(ListDir).mockImplementation(async (dir: string) => {
    if (dir === "/") {
      return [localfs_svc.FileEntry.createFrom({ name: "Users", isDir: true, size: 0, modTime: 1700000000 })];
    }
    if (dir === "/Users/demo") {
      return [
        localfs_svc.FileEntry.createFrom({ name: "local.txt", isDir: false, size: 120, modTime: 1700000000 }),
        localfs_svc.FileEntry.createFrom({ name: "sub", isDir: true, size: 0, modTime: 1700000000 }),
      ];
    }
    return [];
  });

  vi.mocked(OpenTransferSession).mockResolvedValue(
    ssh.TransferSessionInfo.createFrom({ sessionId: "xfer-sess-1", reused: true })
  );
  vi.mocked(DisconnectSSH).mockResolvedValue(undefined);
  vi.mocked(SFTPGetwd).mockResolvedValue("/home/deploy");
  vi.mocked(SFTPListDir).mockImplementation(async (_sid: string, dir: string) => {
    if (dir === "/") {
      return [sftp_svc.FileEntry.createFrom({ name: "home", isDir: true, size: 0, modTime: 1700000000, mode: 0o755 })];
    }
    if (dir === "/home/deploy") {
      return [
        sftp_svc.FileEntry.createFrom({
          name: "remote.log",
          isDir: false,
          size: 500,
          modTime: 1700000000,
          mode: 0o644,
        }),
        sftp_svc.FileEntry.createFrom({ name: "releases", isDir: true, size: 0, modTime: 1700000000, mode: 0o755 }),
      ];
    }
    return [];
  });

  vi.mocked(SFTPStatTargets).mockImplementation(async (_sid: string, paths: string[]) =>
    paths.map((p) => sftp_svc.TargetStat.createFrom({ path: p, exists: false, isDir: false, size: 0, modTime: 0 }))
  );
  vi.mocked(LocalStatTargets).mockImplementation(async (paths: string[]) =>
    paths.map((p) => localfs_svc.TargetStat.createFrom({ path: p, exists: false, isDir: false, size: 0, modTime: 0 }))
  );
  vi.mocked(StartTransfer).mockResolvedValue("xfer-100");
  vi.mocked(CancelTransfer).mockResolvedValue(undefined);
}

describe("TransferTabPanel cross-side transfer operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    globalThis.ResizeObserver = MockResizeObserver;
    __resetTransferStoreForTest();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAssetStore.setState({ assets: [], initialized: true });
    useTerminalStore.setState({ tabData: {} });
    useSFTPStore.setState({ transfers: {} });
  });

  it("drags an item to the other side blank area, folder row, and folder tree node with correct dstPath", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("releases")).toBeInTheDocument();
    });

    const localRow = within(leftPane).getByText("local.txt").closest("tr")!;
    const rightBlank = within(rightPane).getByTestId("transfer-file-table-area");

    // 1) 拖到对侧列表空白处 -> 目标 = 对侧当前目录 /home/deploy
    fireEvent.dragStart(localRow);
    fireEvent.dragOver(rightBlank);
    expect(within(rightPane).getByTestId("transfer-status-bar")).toHaveTextContent("上传 1 项到 prod-ssh:/home/deploy");
    fireEvent.drop(rightBlank);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    const req1 = vi.mocked(StartTransfer).mock.calls[0][0];
    expect(req1.src.kind).toBe("local");
    expect(req1.dst.kind).toBe("ssh");
    expect(req1.dst.sessionId).toBe("xfer-sess-1");
    expect(req1.moveSource).toBe(false);
    expect(req1.items).toEqual([{ srcPath: "/Users/demo/local.txt", dstPath: "/home/deploy/local.txt" }]);

    // 2) 拖到对侧文件夹行 -> 目标 = 该文件夹 /home/deploy/releases
    vi.mocked(StartTransfer).mockClear();
    const releasesRow = within(rightPane).getByText("releases").closest("tr")!;
    fireEvent.dragStart(localRow);
    fireEvent.dragOver(releasesRow);
    expect(within(rightPane).getByTestId("transfer-status-bar")).toHaveTextContent(
      "上传 1 项到 prod-ssh:/home/deploy/releases"
    );
    fireEvent.drop(releasesRow);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].items).toEqual([
      { srcPath: "/Users/demo/local.txt", dstPath: "/home/deploy/releases/local.txt" },
    ]);

    // 3) 拖到对侧目录树行 -> 目标 = 树节点路径 /home
    vi.mocked(StartTransfer).mockClear();
    const rightTree = within(rightPane).getByTestId("transfer-folder-tree");
    const homeTreeNode = await within(rightTree).findByText("home");
    const treeNodeEl = homeTreeNode.closest("[data-testid='transfer-tree-node']")!;
    fireEvent.dragStart(localRow);
    fireEvent.dragOver(treeNodeEl);
    fireEvent.drop(treeNodeEl);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].items).toEqual([
      { srcPath: "/Users/demo/local.txt", dstPath: "/home/local.txt" },
    ]);
  });

  it("drags an item onto a same-side folder row to perform same-side move without StartTransfer", async () => {
    setupLocalAndSSH();
    vi.mocked(LocalMove).mockResolvedValue(undefined);
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(leftPane).getByText("sub")).toBeInTheDocument();
    });

    const localRow = within(leftPane).getByText("local.txt").closest("tr")!;
    const subRow = within(leftPane).getByText("sub").closest("tr")!;

    fireEvent.dragStart(localRow);
    fireEvent.dragOver(subRow);
    expect(within(leftPane).getByTestId("transfer-status-bar")).toHaveTextContent(
      /移动 1 项到 (本机|Local):\/Users\/demo\/sub/
    );
    fireEvent.drop(subRow);

    await waitFor(() => {
      expect(LocalMove).toHaveBeenCalledWith("/Users/demo/local.txt", "/Users/demo/sub/local.txt");
    });
    expect(StartTransfer).not.toHaveBeenCalled();
  });

  it("shows Upload/Download/Copy as the first context menu item depending on source/dest kinds", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    // 本机 -> SSH：上传到 prod-ssh:/home/deploy
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    const uploadItem = screen.getByTestId("transfer-ctx-transferToOther");
    expect(uploadItem).toHaveTextContent("上传到 prod-ssh:/home/deploy");
    fireEvent.click(uploadItem);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].items).toEqual([
      { srcPath: "/Users/demo/local.txt", dstPath: "/home/deploy/local.txt" },
    ]);

    // SSH -> 本机：下载到 本机:/Users/demo
    vi.mocked(StartTransfer).mockClear();
    fireEvent.contextMenu(within(rightPane).getByText("remote.log").closest("tr")!);
    const downloadItem = screen.getByTestId("transfer-ctx-transferToOther");
    expect(downloadItem).toHaveTextContent(/下载到 (本机|Local):\/Users\/demo/);
    fireEvent.click(downloadItem);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    const dlReq = vi.mocked(StartTransfer).mock.calls[0][0];
    expect(dlReq.src.kind).toBe("ssh");
    expect(dlReq.dst.kind).toBe("local");
    expect(dlReq.items).toEqual([{ srcPath: "/home/deploy/remote.log", dstPath: "/Users/demo/remote.log" }]);

    // 切左侧为 OSS，再在右侧 SSH 右键：复制到 cdn-oss:/my-bucket
    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "my-bucket", creationDate: 0 }),
    ]);
    vi.mocked(OSSListObjects).mockResolvedValue(
      oss_svc.ListObjectsResult.createFrom({
        objects: [],
        prefixes: ["assets/"],
        isTruncated: false,
      })
    );
    await act(async () => {
      await useTransferStore.getState().switchSource(tabId, "left", { kind: "oss", assetId: 2, assetName: "cdn-oss" });
      await useTransferStore.getState().navigateSide(tabId, "left", "/my-bucket");
    });

    vi.mocked(StartTransfer).mockClear();
    fireEvent.contextMenu(within(rightPane).getByText("remote.log").closest("tr")!);
    const copyItem = screen.getByTestId("transfer-ctx-transferToOther");
    expect(copyItem).toHaveTextContent("复制到 cdn-oss:/my-bucket");
    fireEvent.click(copyItem);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    const relayReq = vi.mocked(StartTransfer).mock.calls[0][0];
    expect(relayReq.src.kind).toBe("ssh");
    expect(relayReq.dst.kind).toBe("oss");
    expect(relayReq.dst.assetId).toBe(2);
    expect(relayReq.dst.bucket).toBe("my-bucket");
    expect(relayReq.items).toEqual([{ srcPath: "/home/deploy/remote.log", dstPath: "remote.log" }]);

    // OSS 源文件夹传到 SSH：srcPath 须带尾斜杠且无前导斜杠
    vi.mocked(StartTransfer).mockClear();
    await waitFor(() => {
      expect(within(leftPane).getByText("assets")).toBeInTheDocument();
    });
    fireEvent.contextMenu(within(leftPane).getByText("assets").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    const ossSrcReq = vi.mocked(StartTransfer).mock.calls[0][0];
    expect(ossSrcReq.src.kind).toBe("oss");
    expect(ossSrcReq.src.bucket).toBe("my-bucket");
    expect(ossSrcReq.items).toEqual([{ srcPath: "assets/", dstPath: "/home/deploy/assets" }]);
  });

  it("supports cross-side paste with copy (moveSource=false) and cut (moveSource=true)", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    // 复制左侧 local.txt，粘贴到右侧
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-copy"));

    fireEvent.contextMenu(within(rightPane).getByTestId("transfer-file-table-area"));
    const pasteBtn = screen.getByTestId("transfer-ctx-paste");
    expect(pasteBtn).not.toBeDisabled();
    fireEvent.click(pasteBtn);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].moveSource).toBe(false);

    // 剪切左侧 local.txt，粘贴到右侧 -> moveSource=true
    vi.mocked(StartTransfer).mockClear();
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-cut"));

    fireEvent.contextMenu(within(rightPane).getByTestId("transfer-file-table-area"));
    fireEvent.click(screen.getByTestId("transfer-ctx-paste"));

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].moveSource).toBe(true);
  });

  it("handles overwrite, skip, keepBoth (_copy) conflict branches and skips when stat fails", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");
    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    // 1) 保留两者 -> 使用 _copy 路径
    vi.mocked(SFTPStatTargets).mockResolvedValueOnce([
      sftp_svc.TargetStat.createFrom({
        path: "/home/deploy/local.txt",
        exists: true,
        isDir: false,
        size: 80,
        modTime: 1700000000,
        keepBothPath: "/home/deploy/local_copy.txt",
      }),
    ]);

    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));

    const keepBothBtn = await screen.findByRole("button", { name: "保留两者" });
    fireEvent.click(keepBothBtn);

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].items).toEqual([
      { srcPath: "/Users/demo/local.txt", dstPath: "/home/deploy/local_copy.txt" },
    ]);

    // 2) 跳过 -> 不调用 StartTransfer
    vi.mocked(StartTransfer).mockClear();
    vi.mocked(SFTPStatTargets).mockResolvedValueOnce([
      sftp_svc.TargetStat.createFrom({
        path: "/home/deploy/local.txt",
        exists: true,
        isDir: false,
        size: 80,
        modTime: 1700000000,
        keepBothPath: "/home/deploy/local_copy.txt",
      }),
    ]);
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    fireEvent.click(await screen.findByRole("button", { name: "跳过" }));
    await waitFor(() => {
      expect(screen.queryByTestId("file-conflict-dialog")).not.toBeInTheDocument();
    });
    expect(StartTransfer).not.toHaveBeenCalled();

    // 3) 覆盖 -> 使用原目标路径
    vi.mocked(StartTransfer).mockClear();
    vi.mocked(SFTPStatTargets).mockResolvedValueOnce([
      sftp_svc.TargetStat.createFrom({
        path: "/home/deploy/local.txt",
        exists: true,
        isDir: false,
        size: 80,
        modTime: 1700000000,
      }),
    ]);
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    fireEvent.click(await screen.findByRole("button", { name: "覆盖" }));

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(StartTransfer).mock.calls[0][0].items).toEqual([
      { srcPath: "/Users/demo/local.txt", dstPath: "/home/deploy/local.txt" },
    ]);

    // 4) 检查失败 -> 报错并跳过，绝不调用 StartTransfer
    vi.mocked(StartTransfer).mockClear();
    vi.mocked(SFTPStatTargets).mockResolvedValueOnce([
      sftp_svc.TargetStat.createFrom({
        path: "/home/deploy/local.txt",
        exists: false,
        error: "permission denied",
      }),
    ]);
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
    expect(StartTransfer).not.toHaveBeenCalled();
  });

  it("blocks transfer when target is OSS bucket list layer or when either side is disconnected", async () => {
    setupLocalAndSSH();
    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "my-bucket", creationDate: 0 }),
    ]);

    const tabId = openTransferTab({ assetId: 2, assetName: "cdn-oss", assetType: "oss" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(
        within(within(rightPane).getByTestId("transfer-file-table-area")).getByText("my-bucket")
      ).toBeInTheDocument();
    });

    // 右侧在 OSS bucket 列表层（dir === "/"），右键传输和拖拽到 bucket 行都不能作为目标
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    expect(StartTransfer).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();

    vi.mocked(toast.error).mockClear();
    const localRow = within(leftPane).getByText("local.txt").closest("tr")!;
    const bucketRow = within(within(rightPane).getByTestId("transfer-file-table-area"))
      .getByText("my-bucket")
      .closest("tr")!;
    fireEvent.dragStart(localRow);
    fireEvent.drop(bucketRow);
    expect(StartTransfer).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();

    // 切右侧为 SSH，并模拟断线态 -> 不能发起，提示先重连
    vi.mocked(toast.error).mockClear();
    await act(async () => {
      await useTransferStore
        .getState()
        .switchSource(tabId, "right", { kind: "ssh", assetId: 1, assetName: "prod-ssh" });
    });
    act(() => {
      useTransferStore.setState((state) => ({
        tabs: {
          ...state.tabs,
          [tabId]: {
            ...state.tabs[tabId],
            right: { ...state.tabs[tabId].right, connectionStatus: "disconnected", sessionId: null },
          },
        },
      }));
    });

    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    expect(StartTransfer).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it("renders bottom transfer queue with progress, relay badge, error, skipped symlinks, cancel, retry, clear, and refreshes sides on completion", async () => {
    setupLocalAndSSH();
    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "my-bucket", creationDate: 0 }),
    ]);
    vi.mocked(OSSListObjects).mockResolvedValue(
      oss_svc.ListObjectsResult.createFrom({ objects: [], prefixes: [], isTruncated: false })
    );

    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    // 发起一次剪切传输（本机 -> SSH）
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-cut"));
    fireEvent.contextMenu(within(rightPane).getByTestId("transfer-file-table-area"));
    fireEvent.click(screen.getByTestId("transfer-ctx-paste"));

    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });

    // 队列自动展开并显示进度
    const row = await screen.findByTestId("transfer-queue-row-xfer-100");
    emitProgress("xfer-100", {
      status: "progress",
      currentFile: "local.txt",
      filesCompleted: 0,
      filesTotal: 1,
      bytesDone: 50,
      bytesTotal: 100,
      speed: 2048,
    });
    expect(row).toHaveTextContent("50%");

    // 取消按钮调用 CancelTransfer
    fireEvent.click(screen.getByTestId("transfer-queue-cancel-xfer-100"));
    expect(CancelTransfer).toHaveBeenCalledWith("xfer-100");

    // 收到失败事件 + 跳过符号链接
    emitProgress("xfer-100", {
      status: "error",
      error: "disk full",
      skipped: ["/Users/demo/link.txt"],
      failed: [{ srcPath: "/Users/demo/local.txt", dstPath: "/home/deploy/local.txt", error: "disk full" }],
    });
    expect(row).toHaveTextContent("disk full");
    expect(row).toHaveTextContent("link.txt");

    // 点击重试 -> 再次调用 StartTransfer
    vi.mocked(StartTransfer).mockResolvedValueOnce("xfer-101");
    fireEvent.click(screen.getByTestId("transfer-queue-retry-xfer-100"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(2);
    });

    // 清除之前的列表刷新计数，触发 done -> 目标侧与源侧（moveSource=true）都应刷新
    vi.mocked(SFTPListDir).mockClear();
    vi.mocked(ListDir).mockClear();
    emitProgress("xfer-101", { status: "done" });

    await waitFor(() => {
      expect(SFTPListDir).toHaveBeenCalledWith("xfer-sess-1", "/home/deploy");
      expect(ListDir).toHaveBeenCalledWith("/Users/demo");
    });

    // 清除已结束
    fireEvent.click(screen.getByTestId("transfer-queue-clear"));
    expect(screen.queryByTestId("transfer-queue-row-xfer-101")).not.toBeInTheDocument();

    // 远程到远程显示「经本机中转」
    await act(async () => {
      await useTransferStore.getState().switchSource(tabId, "left", { kind: "oss", assetId: 2, assetName: "cdn-oss" });
      await useTransferStore.getState().navigateSide(tabId, "left", "/my-bucket");
    });
    vi.mocked(StartTransfer).mockResolvedValueOnce("xfer-200");
    fireEvent.contextMenu(within(rightPane).getByText("remote.log").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));

    const relayRow = await screen.findByTestId("transfer-queue-row-xfer-200");
    expect(relayRow).toHaveTextContent(/经本机中转|via local/i);
  });

  it("cancels active transfers when closing a transfer tab and prompts confirmation when switching source", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    // 发起一个进行中的传输
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });

    // 尝试切换左侧来源 -> 应弹确认框；点取消则不切换
    fireEvent.click(within(leftPane).getByTestId("source-switcher-trigger"));
    fireEvent.click(within(leftPane).getByTestId("source-option-oss-2"));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toBeInTheDocument();
    // 点取消
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(CancelTransfer).not.toHaveBeenCalled();
    expect(useTabStore.getState().tabs.find((t) => t.id === tabId)?.meta).toMatchObject({
      left: { source: { kind: "local" } },
    });

    // 再次尝试切换 -> 点确认 -> 取消传输并切换来源
    vi.mocked(OSSListBuckets).mockResolvedValue([]);
    fireEvent.click(within(leftPane).getByTestId("source-switcher-trigger"));
    fireEvent.click(within(leftPane).getByTestId("source-option-oss-2"));

    const dialog2 = await screen.findByRole("alertdialog");
    const buttons = within(dialog2).getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);

    await waitFor(() => {
      expect(CancelTransfer).toHaveBeenCalledWith("xfer-100");
    });
    await waitFor(() => {
      expect(useTabStore.getState().tabs.find((t) => t.id === tabId)?.meta).toMatchObject({
        left: { source: { kind: "oss", assetId: 2 } },
      });
    });

    // 再发起一个进行中传输，然后关闭标签页 -> 应调用 CancelTransfer
    vi.mocked(StartTransfer).mockResolvedValueOnce("xfer-300");
    vi.mocked(CancelTransfer).mockClear();
    await act(async () => {
      await useTransferStore.getState().navigateSide(tabId, "left", "/my-bucket");
    });
    fireEvent.contextMenu(within(rightPane).getByText("remote.log").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(2);
    });

    act(() => {
      useTabStore.getState().closeTab(tabId);
    });
    expect(CancelTransfer).toHaveBeenCalledWith("xfer-300");
  });

  it("marks active transfer failed on SSH disconnect and retries with new sessionId after reconnect", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    // 发起从本机到 SSH (ssh-s1) 的传输
    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });

    // 模拟 SSH 侧连接中途断开
    const closedCall = vi.mocked(EventsOn).mock.calls.find((c) => c[0] === "ssh:closed:xfer-sess-1");
    expect(closedCall).toBeDefined();
    act(() => {
      closedCall![1]();
    });

    // 进行中的传输应立即标为失败，并显示重试按钮
    await waitFor(() => {
      expect(useSFTPStore.getState().transfers["xfer-100"]?.status).toBe("error");
    });
    const retryBtn = await screen.findByTestId("transfer-queue-retry-xfer-100");

    // 断线状态下点重试不应带着旧 sessionId 发起，应提示先重连
    vi.mocked(StartTransfer).mockClear();
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
    expect(StartTransfer).not.toHaveBeenCalled();

    // 重新连接获得新会话 ssh-s2
    vi.mocked(OpenTransferSession).mockResolvedValueOnce(
      ssh.TransferSessionInfo.createFrom({ sessionId: "ssh-s2", reused: false })
    );
    const reconnectBtn = within(rightPane).getByRole("button", { name: /重新连接|Reconnect/i });
    fireEvent.click(reconnectBtn);
    await waitFor(() => {
      expect(useTransferStore.getState().tabs[tabId]?.right.sessionId).toBe("ssh-s2");
    });

    // 重连后点重试，应使用新 sessionId "ssh-s2"
    vi.mocked(StartTransfer).mockResolvedValueOnce("xfer-101");
    fireEvent.click(screen.getByTestId("transfer-queue-retry-xfer-100"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    const retryReq = vi.mocked(StartTransfer).mock.calls[0][0];
    expect(retryReq.dst.sessionId).toBe("ssh-s2");
  });

  it("formats multi-item partial failure in queue via i18n instead of hardcoded backend Chinese text", async () => {
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await waitFor(() => {
      expect(within(leftPane).getByText("local.txt")).toBeInTheDocument();
    });

    fireEvent.contextMenu(within(leftPane).getByText("local.txt").closest("tr")!);
    fireEvent.click(screen.getByTestId("transfer-ctx-transferToOther"));
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });

    emitProgress("xfer-100", {
      transferId: "xfer-100",
      status: "error",
      error: "2 项传输失败: permission denied",
      failed: [
        { srcPath: "/Users/demo/a.txt", dstPath: "/home/ops/a.txt", error: "permission denied" },
        { srcPath: "/Users/demo/b.txt", dstPath: "/home/ops/b.txt", error: "disk full" },
      ],
    });

    const row = await screen.findByTestId("transfer-queue-row-xfer-100");
    // 队列应使用 i18n 拼接失败明细，而不是直接吐出后端写死的单条摘要（漏掉第二项 disk full）
    expect(row).toHaveTextContent("a.txt: permission denied");
    expect(row).toHaveTextContent("b.txt: disk full");
  });

  it("uploads OS files dropped onto the SSH side and ignores drops onto the Local side", async () => {
    resetTerminalFileDropCoordinatorForTest();
    vi.mocked(OnFileDrop).mockClear();
    setupLocalAndSSH();
    const tabId = openTransferTab({ assetId: 1, assetName: "prod-ssh", assetType: "ssh" })!;
    render(<TransferTabPanel tabId={tabId} isActive />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");
    await waitFor(() => {
      expect(within(rightPane).getByText("remote.log")).toBeInTheDocument();
    });

    vi.spyOn(leftPane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 500,
      bottom: 600,
      width: 500,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(rightPane, "getBoundingClientRect").mockReturnValue({
      left: 500,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 500,
      height: 600,
      x: 500,
      y: 0,
      toJSON: () => ({}),
    });

    const dropHandler = vi.mocked(OnFileDrop).mock.calls.at(-1)?.[0];
    expect(dropHandler).toBeTypeOf("function");

    // 拖入本机侧不应触发上传
    dropHandler!(100, 100, ["/tmp/from-os.txt"]);
    await Promise.resolve();
    expect(StartTransfer).not.toHaveBeenCalled();

    // 拖入 SSH 侧应走同名检查并经跨来源传输上传到该侧当前目录
    dropHandler!(600, 100, ["/tmp/from-os.txt"]);
    await waitFor(() => {
      expect(StartTransfer).toHaveBeenCalledTimes(1);
    });
    const req = vi.mocked(StartTransfer).mock.calls[0][0];
    expect(req.src.kind).toBe("local");
    expect(req.dst.kind).toBe("ssh");
    expect(req.dst.sessionId).toBe("xfer-sess-1");
    expect(req.items).toEqual([{ srcPath: "/tmp/from-os.txt", dstPath: "/home/deploy/from-os.txt" }]);
    expect(req.moveSource).toBe(false);
    resetTerminalFileDropCoordinatorForTest();
  });
});
