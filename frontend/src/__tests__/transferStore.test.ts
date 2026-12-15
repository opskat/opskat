import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTabStore, type Tab, type TransferTabMeta } from "@/stores/tabStore";
import { useAssetStore } from "@/stores/assetStore";
import {
  openTransferTab,
  useTransferStore,
  __resetTransferStoreForTest,
  restoreTransferTabs,
} from "@/stores/transferStore";
import { asset_entity, localfs_svc, oss_svc, sftp_svc, ssh } from "../../wailsjs/go/models";
import { DisconnectSSH, OpenTransferSession, SFTPGetwd, SFTPListDir } from "../../wailsjs/go/ssh/SSH";
import { HomeDir, ListDir } from "../../wailsjs/go/localfs/LocalFS";
import { OSSListBuckets, OSSListObjects } from "../../wailsjs/go/oss/OSS";
import { EventsOff, EventsOn } from "../../wailsjs/runtime/runtime";

vi.mock("../../wailsjs/go/ssh/SSH", () => ({
  OpenTransferSession: vi.fn(),
  DisconnectSSH: vi.fn(),
  SFTPGetwd: vi.fn(),
  SFTPListDir: vi.fn(),
}));

vi.mock("../../wailsjs/go/localfs/LocalFS", () => ({
  HomeDir: vi.fn(),
  ListDir: vi.fn(),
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
}));

function makeAsset(id: number, name: string, type: string): asset_entity.Asset {
  return asset_entity.Asset.createFrom({
    ID: id,
    Name: name,
    Type: type,
    Config: "{}",
  });
}

function makeTerminalTab(id: string, assetId: number, name: string): Tab {
  return {
    id,
    type: "terminal",
    label: name,
    meta: {
      type: "terminal",
      assetId,
      assetName: name,
      assetIcon: "",
      host: "10.0.0.1",
      port: 22,
      username: "root",
    },
  };
}

describe("transferStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    eventHandlers.clear();
    localStorage.clear();
    __resetTransferStoreForTest();
    useTabStore.setState({ tabs: [], activeTabId: null });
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
    vi.mocked(ListDir).mockResolvedValue([
      localfs_svc.FileEntry.createFrom({ name: "docs", size: 0, isDir: true, modTime: 1700000000 }),
    ]);
    vi.mocked(OpenTransferSession).mockResolvedValue(
      ssh.TransferSessionInfo.createFrom({ sessionId: "xfer-ssh-1", reused: true })
    );
    vi.mocked(DisconnectSSH).mockResolvedValue(undefined);
    vi.mocked(SFTPGetwd).mockResolvedValue("/home/deploy");
    vi.mocked(SFTPListDir).mockResolvedValue([
      sftp_svc.FileEntry.createFrom({ name: "app", size: 0, isDir: true, modTime: 1700000000 }),
    ]);
    vi.mocked(OSSListBuckets).mockResolvedValue([
      oss_svc.BucketItem.createFrom({ name: "prod-bucket", creationDate: 1700000000 }),
    ]);
    vi.mocked(OSSListObjects).mockResolvedValue(
      oss_svc.ListObjectsResult.createFrom({ prefixes: [], objects: [], nextContinuationToken: "", isTruncated: false })
    );
  });

  describe("openTransferTab", () => {
    it("opens a new left=local, right=asset tab right after the asset's existing tab", () => {
      const t1 = makeTerminalTab("term-1", 1, "web-01");
      const t2 = makeTerminalTab("term-2", 2, "web-02");
      useTabStore.setState({ tabs: [t1, t2], activeTabId: "term-2" });

      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" });
      expect(tabId).toBeTruthy();

      const { tabs, activeTabId } = useTabStore.getState();
      expect(tabs).toHaveLength(3);
      // 插在 web-01 终端标签页之后（索引 1）
      expect(tabs[1].id).toBe(tabId);
      expect(tabs[1].type).toBe("transfer");
      expect(tabs[1].label).toContain("⇄");
      expect(tabs[1].label).toContain("web-01");
      expect(activeTabId).toBe(tabId);

      const meta = tabs[1].meta as TransferTabMeta;
      expect(meta.left.source).toEqual({ kind: "local" });
      expect(meta.right.source).toEqual({ kind: "ssh", assetId: 1, assetName: "web-01" });
    });

    it("appends to the end when the asset has no open tab", () => {
      const t2 = makeTerminalTab("term-2", 2, "web-02");
      useTabStore.setState({ tabs: [t2], activeTabId: "term-2" });

      const tabId = openTransferTab({ assetId: 3, assetName: "oss-prod" });
      const { tabs } = useTabStore.getState();
      expect(tabs).toHaveLength(2);
      expect(tabs[1].id).toBe(tabId);
      const meta = tabs[1].meta as TransferTabMeta;
      expect(meta.right.source).toEqual({ kind: "oss", assetId: 3, assetName: "oss-prod" });
    });

    it("deduplicates when an existing transfer tab already has the asset on either side and jumps to dir", async () => {
      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
      useTabStore.getState().activateTab("other-tab");

      const reusedId = openTransferTab({ assetId: 1, assetName: "web-01", dir: "/var/log" });
      expect(reusedId).toBe(tabId);
      expect(useTabStore.getState().tabs).toHaveLength(1);
      expect(useTabStore.getState().activeTabId).toBe(tabId);

      const meta = useTabStore.getState().tabs[0].meta as TransferTabMeta;
      expect(meta.right.dir).toBe("/var/log");
    });

    it("returns null for asset types without transferSourceKind capability", () => {
      const tabId = openTransferTab({ assetId: 4, assetName: "mysql-01" });
      expect(tabId).toBeNull();
      expect(useTabStore.getState().tabs).toHaveLength(0);
    });
  });

  describe("source switching and SSH session lifecycle", () => {
    it("disconnects old SSH session when switching away and updates tab label", async () => {
      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
      await useTransferStore.getState().activateTab(tabId);

      expect(OpenTransferSession).toHaveBeenCalledWith(1);
      const runtimeBefore = useTransferStore.getState().tabs[tabId];
      expect(runtimeBefore.right.sessionId).toBe("xfer-ssh-1");
      expect(runtimeBefore.right.reused).toBe(true);

      await useTransferStore.getState().switchSource(tabId, "right", {
        kind: "oss",
        assetId: 3,
        assetName: "oss-prod",
      });

      expect(DisconnectSSH).toHaveBeenCalledWith("xfer-ssh-1");
      expect(EventsOff).toHaveBeenCalledWith("ssh:closed:xfer-ssh-1");
      const tab = useTabStore.getState().tabs.find((t) => t.id === tabId)!;
      expect(tab.label).toContain("oss-prod");
      expect(tab.label).not.toContain("web-01");
      const meta = tab.meta as TransferTabMeta;
      expect(meta.right.source).toEqual({ kind: "oss", assetId: 3, assetName: "oss-prod" });
      expect(meta.right.dir).toBe("/");
    });

    it("refuses switching to the same source already used by the other side", async () => {
      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
      await useTransferStore.getState().switchSource(tabId, "right", { kind: "local" });

      const meta = useTabStore.getState().tabs[0].meta as TransferTabMeta;
      expect(meta.right.source).toEqual({ kind: "ssh", assetId: 1, assetName: "web-01" });
    });

    it("marks side disconnected when ssh:closed:<sid> event fires", async () => {
      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
      await useTransferStore.getState().activateTab(tabId);

      expect(EventsOn).toHaveBeenCalledWith("ssh:closed:xfer-ssh-1", expect.any(Function));
      const handler = eventHandlers.get("ssh:closed:xfer-ssh-1");
      expect(handler).toBeDefined();
      handler?.();

      const right = useTransferStore.getState().tabs[tabId].right;
      expect(right.connectionStatus).toBe("disconnected");
      expect(right.sessionId).toBeNull();
    });

    it("disconnects all held SSH sessions when transfer tab is closed", async () => {
      const tabId = openTransferTab({ assetId: 1, assetName: "web-01" })!;
      await useTransferStore.getState().activateTab(tabId);

      useTabStore.getState().forceCloseTab(tabId);
      expect(DisconnectSSH).toHaveBeenCalledWith("xfer-ssh-1");
      expect(useTransferStore.getState().tabs[tabId]).toBeUndefined();
    });
  });

  describe("restore hook", () => {
    it("does not connect remote sources until tab is activated for the first time", async () => {
      const restoredTab: Tab = {
        id: "transfer-restored-1",
        type: "transfer",
        label: "本机 ⇄ web-01",
        meta: {
          type: "transfer",
          left: { source: { kind: "local" }, dir: "/Users/demo" },
          right: { source: { kind: "ssh", assetId: 1, assetName: "web-01" }, dir: "/var/www" },
        },
      };
      useTabStore.setState({ tabs: [restoredTab], activeTabId: null });

      restoreTransferTabs([restoredTab]);

      // 恢复后未激活：不应发起 SSH 连接
      expect(OpenTransferSession).not.toHaveBeenCalled();

      // 首次激活后才连接
      await useTransferStore.getState().activateTab("transfer-restored-1");
      expect(OpenTransferSession).toHaveBeenCalledWith(1);
    });

    it("falls back deleted asset to local when other side is remote, or empty when other side is local", () => {
      const tabWithLocal: Tab = {
        id: "transfer-deleted-1",
        type: "transfer",
        label: "本机 ⇄ gone-ssh",
        meta: {
          type: "transfer",
          left: { source: { kind: "local" }, dir: "/Users/demo" },
          right: { source: { kind: "ssh", assetId: 999, assetName: "gone-ssh" }, dir: "/tmp" },
        },
      };
      const tabTwoRemote: Tab = {
        id: "transfer-deleted-2",
        type: "transfer",
        label: "gone-ssh ⇄ web-01",
        meta: {
          type: "transfer",
          left: { source: { kind: "ssh", assetId: 999, assetName: "gone-ssh" }, dir: "/tmp" },
          right: { source: { kind: "ssh", assetId: 1, assetName: "web-01" }, dir: "/home/deploy" },
        },
      };
      useTabStore.setState({ tabs: [tabWithLocal, tabTwoRemote], activeTabId: null });

      restoreTransferTabs([tabWithLocal, tabTwoRemote]);

      const meta1 = useTabStore.getState().tabs[0].meta as TransferTabMeta;
      expect(meta1.left.source).toEqual({ kind: "local" });
      expect(meta1.right.source).toEqual({ kind: "empty" });

      const meta2 = useTabStore.getState().tabs[1].meta as TransferTabMeta;
      expect(meta2.left.source).toEqual({ kind: "local" });
      expect(meta2.right.source).toEqual({ kind: "ssh", assetId: 1, assetName: "web-01" });
    });
  });
});
