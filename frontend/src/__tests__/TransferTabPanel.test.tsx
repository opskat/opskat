import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TransferTabPanel } from "@/components/transfer/TransferTabPanel";
import { useTabStore } from "@/stores/tabStore";
import { useAssetStore } from "@/stores/assetStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { openTransferTab, __resetTransferStoreForTest } from "@/stores/transferStore";
import { asset_entity, localfs_svc, oss_svc, sftp_svc, ssh } from "../../wailsjs/go/models";
import { DisconnectSSH, OpenTransferSession, SFTPGetwd, SFTPListDir } from "../../wailsjs/go/ssh/SSH";
import { HomeDir, ListDir } from "../../wailsjs/go/localfs/LocalFS";
import { OSSListBuckets, OSSListObjects } from "../../wailsjs/go/oss/OSS";

vi.mock("../../wailsjs/go/ssh/SSH", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wailsjs/go/ssh/SSH")>();
  return {
    ...actual,
    OpenTransferSession: vi.fn(),
    DisconnectSSH: vi.fn(),
    SFTPGetwd: vi.fn(),
    SFTPListDir: vi.fn(),
  };
});

vi.mock("../../wailsjs/go/localfs/LocalFS", () => ({
  HomeDir: vi.fn(),
  ListDir: vi.fn(),
  Capabilities: vi.fn().mockResolvedValue({ permissions: true }),
}));

vi.mock("../../wailsjs/go/oss/OSS", () => ({
  OSSListBuckets: vi.fn(),
  OSSListObjects: vi.fn(),
}));

const eventHandlers = new Map<string, (...args: unknown[]) => void>();

vi.mock("../../wailsjs/runtime/runtime", () => ({
  EventsOn: vi.fn((name: string, cb: (...args: unknown[]) => void) => {
    eventHandlers.set(name, cb);
    return () => {
      eventHandlers.delete(name);
    };
  }),
  EventsOff: vi.fn((name: string) => {
    eventHandlers.delete(name);
  }),
  OnFileDrop: vi.fn(),
  OnFileDropOff: vi.fn(),
}));

type ResizeCallbackEntry = {
  el: Element;
  cb: ResizeObserverCallback;
};

const resizeEntries: ResizeCallbackEntry[] = [];

class MockResizeObserver implements ResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(el: Element) {
    resizeEntries.push({ el, cb: this.cb });
  }
  unobserve(el: Element) {
    const idx = resizeEntries.findIndex((item) => item.el === el && item.cb === this.cb);
    if (idx !== -1) resizeEntries.splice(idx, 1);
  }
  disconnect() {
    for (let i = resizeEntries.length - 1; i >= 0; i--) {
      if (resizeEntries[i].cb === this.cb) resizeEntries.splice(i, 1);
    }
  }
}

function triggerResize(el: Element, width: number, height = 600) {
  const entry = {
    target: el,
    contentRect: { width, height, top: 0, left: 0, bottom: height, right: width, x: 0, y: 0, toJSON: () => ({}) },
  } as ResizeObserverEntry;
  for (const item of resizeEntries) {
    if (item.el === el) {
      item.cb([entry], {} as ResizeObserver);
    }
  }
}

function makeAsset(id: number, name: string, type: string): asset_entity.Asset {
  return asset_entity.Asset.createFrom({
    ID: id,
    Name: name,
    Type: type,
    Config: "{}",
  });
}

describe("TransferTabPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    eventHandlers.clear();
    resizeEntries.length = 0;
    localStorage.clear();
    __resetTransferStoreForTest();
    globalThis.ResizeObserver = MockResizeObserver;

    useTabStore.setState({ tabs: [], activeTabId: null });
    useTerminalStore.setState({ tabData: {} });
    useAssetStore.setState({
      assets: [
        makeAsset(1, "web-01", "ssh"),
        makeAsset(2, "web-02", "ssh"),
        makeAsset(3, "oss-prod", "oss"),
        makeAsset(4, "mysql-01", "database"),
      ],
      initialized: true,
    });

    vi.mocked(HomeDir).mockResolvedValue("/Users/demo");
    vi.mocked(ListDir).mockImplementation(async (dir: string) => {
      if (dir === "/Users/demo") {
        return [
          localfs_svc.FileEntry.createFrom({ name: "zeta.txt", size: 100, isDir: false, modTime: 1700000100 }),
          localfs_svc.FileEntry.createFrom({ name: "alpha.txt", size: 500, isDir: false, modTime: 1700000200 }),
          localfs_svc.FileEntry.createFrom({ name: "docs", size: 0, isDir: true, modTime: 1700000050 }),
        ];
      }
      if (dir === "/Users/demo/docs") {
        return [localfs_svc.FileEntry.createFrom({ name: "readme.md", size: 42, isDir: false, modTime: 1700000300 })];
      }
      if (dir === "/Users") {
        return [localfs_svc.FileEntry.createFrom({ name: "demo", size: 0, isDir: true, modTime: 1700000050 })];
      }
      return [];
    });

    vi.mocked(OpenTransferSession).mockResolvedValue(
      ssh.TransferSessionInfo.createFrom({ sessionId: "xfer-ssh-1", reused: true })
    );
    vi.mocked(DisconnectSSH).mockResolvedValue(undefined);
    vi.mocked(SFTPGetwd).mockResolvedValue("/home/deploy");
    vi.mocked(SFTPListDir).mockImplementation(async (_sid: string, dir: string) => {
      if (dir === "/home/deploy") {
        return [
          sftp_svc.FileEntry.createFrom({ name: "releases", size: 0, isDir: true, modTime: 1700000100 }),
          sftp_svc.FileEntry.createFrom({ name: "app.conf", size: 2048, isDir: false, modTime: 1700000200 }),
        ];
      }
      return [];
    });

    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "prod-assets", creationDate: 1700000000 }),
    ]);
    vi.mocked(OSSListObjects).mockResolvedValue(
      oss_svc.ListObjectsResult.createFrom({
        prefixes: ["images/"],
        objects: [
          oss_svc.ObjectItem.createFrom({
            key: "index.html",
            size: 1024,
            lastModified: 1700000500,
            storageClass: "STANDARD",
            isPrefix: false,
          }),
        ],
        nextContinuationToken: "",
        isTruncated: false,
      })
    );
  });

  it("renders connection badges (reused/standalone), handles disconnect overlay on one side only, and reconnects", async () => {
    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    const leftPane = screen.getByTestId("transfer-pane-left");

    await waitFor(() => {
      expect(within(rightPane).getByText("transfer.connection.reused")).toBeInTheDocument();
      expect(within(rightPane).getByText("app.conf")).toBeInTheDocument();
      expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    });

    // 触发右侧断线事件
    act(() => {
      eventHandlers.get("ssh:closed:xfer-ssh-1")?.();
    });

    await waitFor(() => {
      expect(within(rightPane).getByText("transfer.connection.disconnected")).toBeInTheDocument();
    });
    // 左侧仍正常显示，不被断线遮挡
    expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    expect(within(leftPane).queryByText("transfer.connection.disconnected")).not.toBeInTheDocument();

    // 点击重新连接，改为独立连接
    vi.mocked(OpenTransferSession).mockResolvedValueOnce(
      ssh.TransferSessionInfo.createFrom({ sessionId: "xfer-ssh-2", reused: false })
    );
    fireEvent.click(within(rightPane).getByRole("button", { name: "transfer.connection.reconnect" }));

    await waitFor(() => {
      expect(within(rightPane).getByText("transfer.connection.standalone")).toBeInTheDocument();
    });
  });

  it("disables the other side's source in SourceSwitcher and switches to OSS bucket listing", async () => {
    // 模拟 web-01 有已连接终端
    useTabStore.setState({
      tabs: [
        {
          id: "term-1",
          type: "terminal",
          label: "web-01",
          meta: {
            type: "terminal",
            assetId: 1,
            assetName: "web-01",
            assetIcon: "",
            host: "10.0.0.1",
            port: 22,
            username: "root",
          },
        },
      ],
      activeTabId: "term-1",
    });
    useTerminalStore.setState({
      tabData: {
        "term-1": {
          splitTree: { type: "terminal", sessionId: "term-1" },
          activePaneId: "term-1",
          panes: { "term-1": { sessionId: "term-1", transport: "ssh", connected: true, connectedAt: 1 } },
          directoryFollowMode: "off",
        },
      },
    });

    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    await waitFor(() => {
      expect(within(rightPane).getByText("app.conf")).toBeInTheDocument();
    });

    // 打开右侧来源切换器
    fireEvent.click(within(rightPane).getByTestId("source-switcher-trigger"));

    const menu = screen.getByTestId("source-switcher-menu");
    // 左侧正在用本机，因此右侧菜单中本机项被禁用并注明「另一侧在用」
    const localOption = within(menu).getByTestId("source-option-local");
    expect(localOption).toBeDisabled();
    expect(within(localOption).getByText("transfer.source.inUseOnOtherSide")).toBeInTheDocument();

    // 不包含非传输能力的数据库资产 mysql-01
    expect(within(menu).queryByText("mysql-01")).not.toBeInTheDocument();

    // web-01 带已连接终端标记
    expect(within(menu).getByTestId("source-connected-ssh-1")).toBeInTheDocument();

    // 切换到对象存储 oss-prod
    fireEvent.click(within(menu).getByTestId("source-option-oss-3"));

    await waitFor(() => {
      expect(DisconnectSSH).toHaveBeenCalledWith("xfer-ssh-1");
      expect(within(rightPane).getByText("transfer.connection.oss")).toBeInTheDocument();
      const table = within(rightPane).getByRole("table");
      expect(within(table).getByText("prod-assets")).toBeInTheDocument();
      const tree = within(rightPane).getByTestId("transfer-folder-tree");
      expect(within(tree).getByText("prod-assets")).toBeInTheDocument();
    });

    // 双击表格里的 bucket 进入对象列表
    const table = within(rightPane).getByRole("table");
    fireEvent.doubleClick(within(table).getByText("prod-assets"));
    await waitFor(() => {
      expect(within(table).getByText("images")).toBeInTheDocument();
      expect(within(table).getByText("index.html")).toBeInTheDocument();
    });
  });

  it("displays error on local side when LocalFS.HomeDir rejects instead of falling back to /", async () => {
    vi.mocked(HomeDir).mockRejectedValueOnce(new Error("HOME is not set"));
    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await waitFor(() => {
      expect(within(leftPane).getByText(/HOME is not set/)).toBeInTheDocument();
    });
    expect(ListDir).not.toHaveBeenCalledWith("/");
  });

  it("switches horizontal/vertical layout at 800px and hides 4th column below 680px", async () => {
    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const root = screen.getByTestId("transfer-tab-root");
    const leftPane = screen.getByTestId("transfer-pane-left");

    await waitFor(() => {
      expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    });

    // 宽 >= 800 左右排列，侧宽 >= 680 显示第四列（类型）且 >= 440 默认显示目录树
    act(() => {
      triggerResize(root, 1200);
      triggerResize(leftPane, 700);
    });
    expect(root).toHaveAttribute("data-layout", "horizontal");
    expect(within(leftPane).getByText("transfer.columns.localType")).toBeInTheDocument();
    expect(within(leftPane).getByTestId("transfer-folder-tree")).toBeInTheDocument();

    // 宽 < 800 上下排列，侧宽 < 680 隐藏第四列；侧宽 < 440 默认收起目录树
    act(() => {
      triggerResize(root, 720);
      triggerResize(leftPane, 400);
    });
    expect(root).toHaveAttribute("data-layout", "vertical");
    expect(within(leftPane).queryByText("transfer.columns.localType")).not.toBeInTheDocument();
    expect(within(leftPane).queryByTestId("transfer-folder-tree")).not.toBeInTheDocument();

    // 窄侧点击目录树按钮展开，并记住窄偏好
    fireEvent.click(within(leftPane).getByTestId("transfer-toggle-tree"));
    expect(within(leftPane).getByTestId("transfer-folder-tree")).toBeInTheDocument();
  });

  it("sorts entries by header click while keeping directories before files", async () => {
    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await waitFor(() => {
      expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    });

    const getRowNames = () =>
      within(leftPane)
        .getAllByTestId("transfer-entry-row")
        .map((row) => row.getAttribute("data-entry-name"));

    // 默认按名称升序：docs（目录在前）, alpha.txt, zeta.txt
    expect(getRowNames()).toEqual(["docs", "alpha.txt", "zeta.txt"]);

    // 再点名称表头反向降序：目录 docs 仍在最前，文件反向为 zeta.txt, alpha.txt
    fireEvent.click(within(leftPane).getByTestId("sort-header-name"));
    expect(getRowNames()).toEqual(["docs", "zeta.txt", "alpha.txt"]);
  });

  it("switches active side with Tab, navigates with Enter/Backspace, and suppresses shortcuts while editing path", async () => {
    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const root = screen.getByTestId("transfer-tab-root");
    const leftPane = screen.getByTestId("transfer-pane-left");
    const rightPane = screen.getByTestId("transfer-pane-right");

    await waitFor(() => {
      expect(within(leftPane).getByText("docs")).toBeInTheDocument();
    });

    // 默认左侧为当前侧
    expect(leftPane).toHaveAttribute("data-active-side", "true");
    expect(rightPane).toHaveAttribute("data-active-side", "false");

    // Tab 切换到右侧
    fireEvent.keyDown(root, { key: "Tab" });
    expect(leftPane).toHaveAttribute("data-active-side", "false");
    expect(rightPane).toHaveAttribute("data-active-side", "true");

    // 点击左侧回到左侧
    fireEvent.mouseDown(leftPane);
    expect(leftPane).toHaveAttribute("data-active-side", "true");

    // 选中 docs 目录后按 Enter 进入
    fireEvent.click(within(leftPane).getByText("docs"));
    fireEvent.keyDown(root, { key: "Enter" });
    await waitFor(() => {
      expect(within(leftPane).getByText("readme.md")).toBeInTheDocument();
    });

    // 按 Backspace 回上一级 (/Users/demo)
    fireEvent.keyDown(root, { key: "Backspace" });
    await waitFor(() => {
      expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    });

    // 编辑路径栏时不触发 Tab 切换当前侧或 Backspace 返回上一级
    const pathInput = within(leftPane).getByTestId("transfer-path-input");
    fireEvent.focus(pathInput);
    fireEvent.keyDown(pathInput, { key: "Tab" });
    expect(leftPane).toHaveAttribute("data-active-side", "true");
    fireEvent.blur(pathInput);

    // 来源切换器展开时不触发 Tab 切换当前侧
    fireEvent.click(within(leftPane).getByTestId("source-switcher-trigger"));
    fireEvent.keyDown(root, { key: "Tab" });
    expect(leftPane).toHaveAttribute("data-active-side", "true");
  });

  it("expands ancestors, highlights current node, and scrolls into view when navigating to a deep directory", async () => {
    const prevScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    try {
      vi.mocked(ListDir).mockImplementation(async (dir: string) => {
        if (dir === "/") {
          return [
            localfs_svc.FileEntry.createFrom({ name: "Users", size: 0, isDir: true, modTime: 1 }),
            localfs_svc.FileEntry.createFrom({ name: "tmp", size: 0, isDir: true, modTime: 1 }),
          ];
        }
        if (dir === "/Users") {
          return [localfs_svc.FileEntry.createFrom({ name: "demo", size: 0, isDir: true, modTime: 1 })];
        }
        if (dir === "/Users/demo") {
          return [localfs_svc.FileEntry.createFrom({ name: "docs", size: 0, isDir: true, modTime: 1 })];
        }
        if (dir === "/tmp") {
          return [localfs_svc.FileEntry.createFrom({ name: "xfer-verify", size: 0, isDir: true, modTime: 1 })];
        }
        if (dir === "/tmp/xfer-verify") {
          return [localfs_svc.FileEntry.createFrom({ name: "proj", size: 0, isDir: true, modTime: 1 })];
        }
        if (dir === "/tmp/xfer-verify/proj") {
          return [localfs_svc.FileEntry.createFrom({ name: "main.go", size: 120, isDir: false, modTime: 1 })];
        }
        return [];
      });

      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
      render(<TransferTabPanel tabId={tabId} isActive={true} />);

      const leftPane = screen.getByTestId("transfer-pane-left");
      const leftTree = within(leftPane).getByTestId("transfer-folder-tree");

      // 初始进入 /Users/demo 时，树已展开 / -> /Users 并高亮 /Users/demo
      await waitFor(() => {
        const demoNode = leftTree.querySelector<HTMLElement>('[data-tree-path="/Users/demo"]');
        expect(demoNode).not.toBeNull();
        expect(demoNode).toHaveAttribute("aria-selected", "true");
      });

      scrollIntoView.mockClear();

      // 通过路径栏跳转到深层目录 /tmp/xfer-verify/proj
      const pathInput = within(leftPane).getByTestId("transfer-path-input");
      fireEvent.focus(pathInput);
      fireEvent.change(pathInput, { target: { value: "/tmp/xfer-verify/proj" } });
      fireEvent.keyDown(pathInput, { key: "Enter" });

      await waitFor(() => {
        expect(within(leftPane).getByText("main.go")).toBeInTheDocument();
        const tmpNode = leftTree.querySelector<HTMLElement>('[data-tree-path="/tmp"]');
        const verifyNode = leftTree.querySelector<HTMLElement>('[data-tree-path="/tmp/xfer-verify"]');
        const projNode = leftTree.querySelector<HTMLElement>('[data-tree-path="/tmp/xfer-verify/proj"]');
        expect(tmpNode).toHaveAttribute("aria-expanded", "true");
        expect(verifyNode).toHaveAttribute("aria-expanded", "true");
        expect(projNode).toHaveAttribute("aria-selected", "true");
        expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = prevScrollIntoView;
    }
  });

  it("reveals and highlights the new starting directory after switching source", async () => {
    vi.mocked(SFTPListDir).mockImplementation(async (sid: string, dir: string) => {
      if (sid === "xfer-ssh-1") {
        if (dir === "/") return [sftp_svc.FileEntry.createFrom({ name: "home", size: 0, isDir: true, modTime: 1 })];
        if (dir === "/home")
          return [sftp_svc.FileEntry.createFrom({ name: "deploy", size: 0, isDir: true, modTime: 1 })];
        if (dir === "/home/deploy") {
          return [sftp_svc.FileEntry.createFrom({ name: "app.conf", size: 2048, isDir: false, modTime: 1 })];
        }
        return [];
      }
      if (sid === "xfer-ssh-2") {
        if (dir === "/") return [sftp_svc.FileEntry.createFrom({ name: "srv", size: 0, isDir: true, modTime: 1 })];
        if (dir === "/srv") return [sftp_svc.FileEntry.createFrom({ name: "app", size: 0, isDir: true, modTime: 1 })];
        if (dir === "/srv/app") {
          return [sftp_svc.FileEntry.createFrom({ name: "current", size: 0, isDir: true, modTime: 1 })];
        }
        if (dir === "/srv/app/current") {
          return [sftp_svc.FileEntry.createFrom({ name: "server.bin", size: 1024, isDir: false, modTime: 1 })];
        }
        return [];
      }
      return [];
    });

    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    const rightTree = within(rightPane).getByTestId("transfer-folder-tree");

    await waitFor(() => {
      const deployNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/home/deploy"]');
      expect(deployNode).not.toBeNull();
      expect(deployNode).toHaveAttribute("aria-selected", "true");
    });

    // 切换右侧来源到 web-02（起始目录 /srv/app/current）
    vi.mocked(OpenTransferSession).mockResolvedValueOnce(
      ssh.TransferSessionInfo.createFrom({ sessionId: "xfer-ssh-2", reused: false })
    );
    vi.mocked(SFTPGetwd).mockResolvedValueOnce("/srv/app/current");

    fireEvent.click(within(rightPane).getByTestId("source-switcher-trigger"));
    fireEvent.click(within(screen.getByTestId("source-switcher-menu")).getByTestId("source-option-ssh-2"));

    await waitFor(() => {
      expect(within(rightPane).getByText("server.bin")).toBeInTheDocument();
      const srvNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/srv"]');
      const appNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/srv/app"]');
      const currentNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/srv/app/current"]');
      expect(srvNode).toHaveAttribute("aria-expanded", "true");
      expect(appNode).toHaveAttribute("aria-expanded", "true");
      expect(currentNode).toHaveAttribute("aria-selected", "true");
      // 旧来源的节点已清空
      expect(rightTree.querySelector('[data-tree-path="/home/deploy"]')).toBeNull();
    });
  });

  it("reveals and highlights OSS bucket and nested prefix path /bucket/a/b in the tree", async () => {
    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "bucket", creationDate: 1700000000 }),
    ]);
    vi.mocked(OSSListObjects).mockImplementation(async (req) => {
      if (req.bucket === "bucket" && req.prefix === "") {
        return oss_svc.ListObjectsResult.createFrom({
          prefixes: ["a/"],
          objects: [],
          nextContinuationToken: "",
          isTruncated: false,
        });
      }
      if (req.bucket === "bucket" && req.prefix === "a/") {
        return oss_svc.ListObjectsResult.createFrom({
          prefixes: ["a/b/"],
          objects: [],
          nextContinuationToken: "",
          isTruncated: false,
        });
      }
      if (req.bucket === "bucket" && req.prefix === "a/b/") {
        return oss_svc.ListObjectsResult.createFrom({
          prefixes: [],
          objects: [
            oss_svc.ObjectItem.createFrom({
              key: "a/b/data.json",
              size: 64,
              lastModified: 1700000500,
              storageClass: "STANDARD",
              isPrefix: false,
            }),
          ],
          nextContinuationToken: "",
          isTruncated: false,
        });
      }
      return oss_svc.ListObjectsResult.createFrom({
        prefixes: [],
        objects: [],
        nextContinuationToken: "",
        isTruncated: false,
      });
    });

    const tabId = openTransferTab({ assetId: 3, assetName: "oss-prod" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const rightPane = screen.getByTestId("transfer-pane-right");
    const rightTree = within(rightPane).getByTestId("transfer-folder-tree");

    await waitFor(() => {
      expect(within(rightTree).getByText("bucket")).toBeInTheDocument();
    });

    // 通过路径栏直接跳转到 /bucket/a/b
    const pathInput = within(rightPane).getByTestId("transfer-path-input");
    fireEvent.focus(pathInput);
    fireEvent.change(pathInput, { target: { value: "/bucket/a/b" } });
    fireEvent.keyDown(pathInput, { key: "Enter" });

    await waitFor(() => {
      expect(within(rightPane).getByText("data.json")).toBeInTheDocument();
      const bucketNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/bucket"]');
      const aNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/bucket/a"]');
      const bNode = rightTree.querySelector<HTMLElement>('[data-tree-path="/bucket/a/b"]');
      expect(bucketNode).toHaveAttribute("aria-expanded", "true");
      expect(aNode).toHaveAttribute("aria-expanded", "true");
      expect(bNode).toHaveAttribute("aria-selected", "true");
    });
  });

  it("lists Windows drive letters at virtual root by querying '/' instead of empty path", async () => {
    vi.mocked(HomeDir).mockResolvedValue("C:\\");
    vi.mocked(ListDir).mockImplementation(async (dir: string) => {
      if (dir === "") {
        throw new Error('invalid local path "": must be absolute');
      }
      if (dir === "/" || dir === "\\") {
        return [
          { name: "C:\\", isDir: true, size: 0, modTime: 0 },
          { name: "D:\\", isDir: true, size: 0, modTime: 0 },
        ];
      }
      if (dir === "C:\\") {
        return [{ name: "Users", isDir: true, size: 0, modTime: 1700000000 }];
      }
      return [];
    });

    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await waitFor(() => {
      expect(within(leftPane).getByText("Users")).toBeInTheDocument();
    });

    // 点「上一级」从 C:\ 回到 Windows 根层（列出盘符），不应向后端发空路径 ""
    fireEvent.click(within(leftPane).getByTestId("transfer-parent-btn"));

    await waitFor(() => {
      const table = within(leftPane).getByRole("table");
      expect(within(table).getByText("C:\\")).toBeInTheDocument();
      expect(within(table).getByText("D:\\")).toBeInTheDocument();
    });
    expect(ListDir).not.toHaveBeenCalledWith("");
  });

  it("does not trigger inline rename when pressing Enter on a selected file", async () => {
    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const root = screen.getByTestId("transfer-tab-root");
    const leftPane = screen.getByTestId("transfer-pane-left");

    await waitFor(() => {
      expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    });

    fireEvent.click(within(leftPane).getByText("alpha.txt"));
    fireEvent.keyDown(root, { key: "Enter" });

    expect(within(leftPane).queryByTestId("transfer-inline-name-input")).not.toBeInTheDocument();
  });

  it("preserves existing list entries and displays error on that side when navigating to an unreadable local dir", async () => {
    vi.mocked(ListDir).mockImplementation(async (dir: string) => {
      if (dir === "/Users/demo") {
        return [
          { name: "secret", isDir: true, size: 0, modTime: 1700000000 },
          { name: "alpha.txt", isDir: false, size: 120, modTime: 1700000100 },
        ];
      }
      if (dir === "/Users/demo/secret") {
        throw new Error("permission denied");
      }
      return [];
    });

    const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
    render(<TransferTabPanel tabId={tabId} isActive={true} />);

    const leftPane = screen.getByTestId("transfer-pane-left");
    await waitFor(() => {
      expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
    });

    fireEvent.doubleClick(within(leftPane).getByText("secret"));

    await waitFor(() => {
      expect(within(leftPane).getByText(/permission denied/)).toBeInTheDocument();
    });
    // 列表中其它项（alpha.txt）仍保持原状，不被清空
    expect(within(leftPane).getByText("alpha.txt")).toBeInTheDocument();
  });
});
