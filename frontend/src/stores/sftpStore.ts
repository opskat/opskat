import { create } from "zustand";
import { SFTPUploadFile, SFTPDownload, SFTPDownloadDir, SFTPCancelTransfer } from "../../wailsjs/go/ssh/SSH";
import { StartTransfer, CancelTransfer } from "../../wailsjs/go/xfer/Xfer";
import type { xfer_svc } from "../../wailsjs/go/models";
import { EventsOn, EventsOff } from "../../wailsjs/runtime/runtime";
import { registerTabCloseHook, registerTabReplaceHook, type TransferSource } from "./tabStore";

export interface XferFailedItem {
  srcPath: string;
  dstPath: string;
  error: string;
}

export interface XferTransferMeta {
  srcSide: "left" | "right";
  dstSide: "left" | "right";
  srcSource: TransferSource;
  dstSource: TransferSource;
  srcLabel: string;
  dstLabel: string;
  srcDir: string;
  dstDir: string;
  displayName: string;
  itemCount: number;
  /** 远程到远程传输经本机流式中转。 */
  isRelay: boolean;
  moveSource: boolean;
}

export interface SFTPTransfer {
  transferId: string;
  tabId: string;
  sessionId: string;
  direction: "upload" | "download" | "relay";
  currentFile: string;
  filesCompleted: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  speed: number;
  status: "active" | "done" | "error" | "cancelled";
  error?: string;
  /** 下载落地的本地路径（文件或目录），由后端在终态事件里给出；上传无此值。 */
  localPath?: string;
  /** 跨来源传输跳过的符号链接路径列表。 */
  skipped?: string[];
  /** 跨来源传输逐项失败详情。 */
  failed?: XferFailedItem[];
  /** 跨来源传输上下文（仅文件传输标签页发起的传输携带）。 */
  xferMeta?: XferTransferMeta;
  /** 重试所需参数；ZMODEM 这类前端驱动的传输没有，不可重试。 */
  retry?: SFTPRetrySpec;
  /** 跨来源传输的重试规格（与 SFTPRetrySpec 隔离，避免影响侧栏面板消费者）。 */
  xferRetry?: XferRetrySpec;
}

export interface XferRetrySpec {
  direction: "upload" | "download" | "relay";
  request: xfer_svc.StartTransferRequest;
  xferMeta: XferTransferMeta;
}

export type SFTPRetrySpec =
  | { kind: "upload"; localPath: string; remotePath: string }
  | { kind: "download"; remotePath: string }
  | { kind: "downloadDir"; remotePath: string };

export interface SFTPTransferTarget {
  tabId: string;
  sessionId: string;
}

const DEFAULT_FILE_MANAGER_WIDTH = 280;
const MIN_FILE_MANAGER_WIDTH = 200;
const MAX_FILE_MANAGER_WIDTH = 600;

// 文件面板目录树的开合与两种排列下的分隔条位置:全局一份(不分标签页),跨重启保留。
const FOLDER_TREE_STORAGE_KEY = "opskat:sftp-folder-tree";
const DEFAULT_FOLDER_TREE_WIDTH = 180;

interface FolderTreeLayout {
  /** 宽面板（左右排列，≥440px）时目录树的开合；保留旧键名以便升级后旧偏好作为宽面板选择。 */
  folderTreeVisible: boolean;
  /** 窄面板（上下排列，<440px）时目录树的开合；默认收起。 */
  folderTreeNarrowVisible: boolean;
  /** 左右排列时树的宽度(px)。 */
  folderTreeWidth: number;
  /** 上下排列时树的高度(px);null 表示用户还没拖过,按可用高度的默认比例显示。 */
  folderTreeHeight: number | null;
}

export function selectFolderTreeVisible(sideBySide: boolean) {
  return (state: Pick<FolderTreeLayout, "folderTreeVisible" | "folderTreeNarrowVisible">) =>
    sideBySide ? state.folderTreeVisible : state.folderTreeNarrowVisible;
}

function loadFolderTreeLayout(): FolderTreeLayout {
  const defaults: FolderTreeLayout = {
    folderTreeVisible: true,
    folderTreeNarrowVisible: false,
    folderTreeWidth: DEFAULT_FOLDER_TREE_WIDTH,
    folderTreeHeight: null,
  };
  const raw = localStorage.getItem(FOLDER_TREE_STORAGE_KEY);
  if (!raw) return defaults;
  try {
    const saved = JSON.parse(raw) as Partial<FolderTreeLayout>;
    return {
      folderTreeVisible:
        typeof saved.folderTreeVisible === "boolean" ? saved.folderTreeVisible : defaults.folderTreeVisible,
      folderTreeNarrowVisible:
        typeof saved.folderTreeNarrowVisible === "boolean"
          ? saved.folderTreeNarrowVisible
          : defaults.folderTreeNarrowVisible,
      folderTreeWidth: typeof saved.folderTreeWidth === "number" ? saved.folderTreeWidth : defaults.folderTreeWidth,
      folderTreeHeight: typeof saved.folderTreeHeight === "number" ? saved.folderTreeHeight : defaults.folderTreeHeight,
    };
  } catch {
    // 存档被手改坏时退回默认布局:这只是界面偏好,丢掉比让面板起不来强。
    return defaults;
  }
}

function saveFolderTreeLayout(state: FolderTreeLayout) {
  const { folderTreeVisible, folderTreeNarrowVisible, folderTreeWidth, folderTreeHeight } = state;
  localStorage.setItem(
    FOLDER_TREE_STORAGE_KEY,
    JSON.stringify({ folderTreeVisible, folderTreeNarrowVisible, folderTreeWidth, folderTreeHeight })
  );
}

// ZMODEM 这类"前端驱动协议、后端只做本地文件 IO"的传输，取消逻辑（中止 zmodem.js 会话
// + 后端 Abort）和 SFTP 不同，没法走 SFTPCancelTransfer。这里按 transferId 注册各自的取消
// 回调，cancelTransfer 查表分派、查不到再回落 SFTP 默认取消。extend-by-registration，
// 避免在共享的 cancelTransfer 里按传输类型字符串分支。
const cancelHandlers = new Map<string, () => void>();
const finishedHandlers = new Map<string, (transfer: SFTPTransfer) => void>();

/** 重试跨来源传输前解析最新会话 ID（如 SSH 断线重连后刷新 sessionId），避免使用已失效的旧会话。 */
type XferRetryResolver = (tabId: string, retry: XferRetrySpec) => xfer_svc.StartTransferRequest;
let xferRetryResolver: XferRetryResolver | null = null;

export function registerXferRetryResolver(resolver: XferRetryResolver | null) {
  xferRetryResolver = resolver;
}

export interface StartXferTransferParams {
  tabId: string;
  direction: "upload" | "download" | "relay";
  request: xfer_svc.StartTransferRequest;
  xferMeta: XferTransferMeta;
  onFinished?: (transfer: SFTPTransfer) => void;
}

interface SFTPState extends FolderTreeLayout {
  transfers: Record<string, SFTPTransfer>;

  // File manager panel state
  fileManagerOpenTabs: Record<string, boolean>;
  fileManagerPaths: Record<string, string>;
  fileManagerWidth: number;

  /** 上传本地文件或目录到 remotePath（目标完整路径；同名冲突由调用方先决定）。 */
  startUploadFile: (target: SFTPTransferTarget, localPath: string, remotePath: string) => Promise<string | null>;
  startDownload: (target: SFTPTransferTarget, remotePath: string) => Promise<string | null>;
  startDownloadDir: (target: SFTPTransferTarget, remotePath: string) => Promise<string | null>;
  /** 发起跨来源传输并复用统一的 transfer:progress 订阅、取消与重试机制。 */
  startXferTransfer: (params: StartXferTransferParams) => Promise<string | null>;
  /** 登记一个外部驱动（如 ZMODEM）的传输：复用进度订阅 + 注册其专属取消回调。 */
  subscribeExternalTransfer: (
    transferId: string,
    target: SFTPTransferTarget,
    direction: "upload" | "download",
    onCancel: () => void
  ) => void;
  cancelTransfer: (transferId: string) => void;
  /** 用同样的参数重新发起一次失败/已取消的传输；新行取代旧行（下载会重新询问保存位置）。 */
  retryTransfer: (transferId: string) => Promise<string | null>;
  clearTransfer: (transferId: string) => void;
  clearCompleted: () => void;
  clearCompletedForSession: (sessionId: string) => void;
  clearCompletedForTab: (tabId: string) => void;
  clearTransfersForTab: (tabId: string) => void;
  failActiveTransfersForSide: (tabId: string, side: "left" | "right", error: string) => void;
  getSessionTransfers: (sessionId: string) => SFTPTransfer[];
  getTabTransfers: (tabId: string) => SFTPTransfer[];

  toggleFileManager: (tabId: string) => void;
  /** 幂等打开文件管理面板（ZMODEM 传输开始时用，确保进度 UI 可见）。 */
  openFileManager: (tabId: string) => void;
  setFileManagerPath: (tabId: string, path: string) => void;
  setFileManagerWidth: (width: number) => void;
  toggleFolderTree: (sideBySide: boolean) => void;
  setFolderTreeWidth: (width: number) => void;
  setFolderTreeHeight: (height: number) => void;
}

function subscribeProgress(
  transferId: string,
  target: SFTPTransferTarget,
  direction: "upload" | "download" | "relay",
  set: (fn: (state: SFTPState) => Partial<SFTPState>) => void,
  get: () => SFTPState,
  retry?: SFTPRetrySpec,
  xferMeta?: XferTransferMeta,
  onFinished?: (transfer: SFTPTransfer) => void,
  xferRetry?: XferRetrySpec
) {
  if (onFinished) {
    finishedHandlers.set(transferId, onFinished);
  }
  // Initialize transfer in store
  set((state) => ({
    transfers: {
      ...state.transfers,
      [transferId]: {
        transferId,
        tabId: target.tabId,
        sessionId: target.sessionId,
        direction,
        currentFile: "",
        filesCompleted: 0,
        filesTotal: 0,
        bytesDone: 0,
        bytesTotal: 0,
        speed: 0,
        status: "active",
        xferMeta,
        retry,
        xferRetry,
      },
    },
  }));

  const eventName = "transfer:progress:" + transferId;
  EventsOn(
    eventName,
    (event: {
      transferId: string;
      status: string;
      currentFile?: string;
      filesCompleted?: number;
      filesTotal?: number;
      bytesDone?: number;
      bytesTotal?: number;
      speed?: number;
      error?: string;
      localPath?: string;
      skipped?: string[];
      failed?: XferFailedItem[];
    }) => {
      const transfers = get().transfers;
      const existing = transfers[transferId];
      if (!existing) return;

      // 终态事件由后端回填最终计数时采用（防止末条 progress 与终态在事件通道乱序导致停在旧字节数）；
      // 侧栏原有 SFTP 终态未填充计数（0/0）时保留之前收到的 progress 计数。
      const hasFinalTotals = (event.bytesTotal ?? 0) > 0 || (event.filesTotal ?? 0) > 0;
      const doneCounts = hasFinalTotals
        ? {
            filesCompleted: event.filesCompleted ?? existing.filesCompleted,
            filesTotal: event.filesTotal ?? existing.filesTotal,
            bytesDone: event.bytesDone ?? existing.bytesDone,
            bytesTotal: event.bytesTotal ?? existing.bytesTotal,
          }
        : {};

      switch (event.status) {
        case "progress":
          set((state) => ({
            transfers: {
              ...state.transfers,
              [transferId]: {
                ...existing,
                currentFile: event.currentFile || existing.currentFile,
                filesCompleted: event.filesCompleted ?? existing.filesCompleted,
                filesTotal: event.filesTotal ?? existing.filesTotal,
                bytesDone: event.bytesDone ?? existing.bytesDone,
                bytesTotal: event.bytesTotal ?? existing.bytesTotal,
                speed: event.speed ?? existing.speed,
              },
            },
          }));
          break;
        case "done": {
          const updated: SFTPTransfer = {
            ...existing,
            ...doneCounts,
            status: "done",
            localPath: event.localPath || existing.localPath,
            skipped: event.skipped ?? existing.skipped,
            failed: event.failed ?? existing.failed,
          };
          set((state) => ({
            transfers: {
              ...state.transfers,
              [transferId]: updated,
            },
          }));
          cancelHandlers.delete(transferId);
          EventsOff(eventName);
          finishedHandlers.get(transferId)?.(updated);
          break;
        }
        case "cancelled": {
          // 后端显式发 "cancelled"（SFTP 在 internal/app/ssh/sftp.go 里按 context.Canceled 映射）。
          const updated: SFTPTransfer = {
            ...existing,
            ...doneCounts,
            status: "cancelled",
            skipped: event.skipped ?? existing.skipped,
            failed: event.failed ?? existing.failed,
          };
          set((state) => ({
            transfers: {
              ...state.transfers,
              [transferId]: updated,
            },
          }));
          cancelHandlers.delete(transferId);
          EventsOff(eventName);
          finishedHandlers.get(transferId)?.(updated);
          break;
        }
        case "error": {
          const updated: SFTPTransfer = {
            ...existing,
            ...doneCounts,
            status: "error",
            error: event.error,
            skipped: event.skipped ?? existing.skipped,
            failed: event.failed ?? existing.failed,
          };
          set((state) => ({
            transfers: {
              ...state.transfers,
              [transferId]: updated,
            },
          }));
          cancelHandlers.delete(transferId);
          EventsOff(eventName);
          finishedHandlers.get(transferId)?.(updated);
          break;
        }
      }
    }
  );
}

export const useSFTPStore = create<SFTPState>((set, get) => ({
  transfers: {},
  fileManagerOpenTabs: {},
  fileManagerPaths: {},
  fileManagerWidth: DEFAULT_FILE_MANAGER_WIDTH,
  ...loadFolderTreeLayout(),

  startUploadFile: async (target, localPath, remotePath) => {
    const transferId = await SFTPUploadFile(target.sessionId, localPath, remotePath);
    if (!transferId) return null;
    subscribeProgress(transferId, target, "upload", set, get, { kind: "upload", localPath, remotePath });
    return transferId;
  },

  startDownload: async (target, remotePath) => {
    const transferId = await SFTPDownload(target.sessionId, remotePath);
    if (!transferId) return null;
    subscribeProgress(transferId, target, "download", set, get, { kind: "download", remotePath });
    return transferId;
  },

  startDownloadDir: async (target, remotePath) => {
    const transferId = await SFTPDownloadDir(target.sessionId, remotePath);
    if (!transferId) return null;
    subscribeProgress(transferId, target, "download", set, get, { kind: "downloadDir", remotePath });
    return transferId;
  },

  startXferTransfer: async ({ tabId, direction, request, xferMeta, onFinished }) => {
    const transferId = await StartTransfer(request);
    if (!transferId) return null;
    cancelHandlers.set(transferId, () => {
      void CancelTransfer(transferId);
    });
    subscribeProgress(transferId, { tabId, sessionId: "" }, direction, set, get, undefined, xferMeta, onFinished, {
      direction,
      request,
      xferMeta,
    });
    return transferId;
  },

  subscribeExternalTransfer: (transferId, target, direction, onCancel) => {
    cancelHandlers.set(transferId, onCancel);
    subscribeProgress(transferId, target, direction, set, get);
  },

  cancelTransfer: (transferId) => {
    const handler = cancelHandlers.get(transferId);
    if (handler) {
      handler();
      return;
    }
    SFTPCancelTransfer(transferId);
  },

  retryTransfer: async (transferId) => {
    const old = get().transfers[transferId];
    if (!old) return null;
    const onFinished = finishedHandlers.get(transferId);
    if (old.xferRetry) {
      const request = xferRetryResolver ? xferRetryResolver(old.tabId, old.xferRetry) : old.xferRetry.request;
      const newId = await get().startXferTransfer({
        tabId: old.tabId,
        direction: old.xferRetry.direction,
        request,
        xferMeta: old.xferRetry.xferMeta,
        onFinished,
      });
      if (newId) get().clearTransfer(transferId);
      return newId;
    }
    if (!old.retry) return null;
    const target = { tabId: old.tabId, sessionId: old.sessionId };
    const spec = old.retry;
    const { startUploadFile, startDownload, startDownloadDir } = get();
    const newId =
      spec.kind === "upload"
        ? await startUploadFile(target, spec.localPath, spec.remotePath)
        : spec.kind === "download"
          ? await startDownload(target, spec.remotePath)
          : await startDownloadDir(target, spec.remotePath);
    if (newId) get().clearTransfer(transferId);
    return newId;
  },

  clearTransfer: (transferId) => {
    const existing = get().transfers[transferId];
    if (existing?.status === "active") {
      EventsOff("transfer:progress:" + transferId);
    }
    cancelHandlers.delete(transferId);
    finishedHandlers.delete(transferId);
    set((state) => {
      const { [transferId]: _, ...rest } = state.transfers;
      return { transfers: rest };
    });
  },

  clearCompleted: () => {
    set((state) => {
      const active: Record<string, SFTPTransfer> = {};
      for (const [id, t] of Object.entries(state.transfers)) {
        if (t.status === "active") {
          active[id] = t;
        } else {
          finishedHandlers.delete(id);
        }
      }
      return { transfers: active };
    });
  },

  clearCompletedForSession: (sessionId) => {
    set((state) => {
      const kept: Record<string, SFTPTransfer> = {};
      for (const [id, t] of Object.entries(state.transfers)) {
        if (t.sessionId !== sessionId || t.status === "active") {
          kept[id] = t;
        } else {
          finishedHandlers.delete(id);
        }
      }
      return { transfers: kept };
    });
  },

  clearCompletedForTab: (tabId) => {
    set((state) => {
      const kept: Record<string, SFTPTransfer> = {};
      for (const [id, t] of Object.entries(state.transfers)) {
        if (t.tabId !== tabId || t.status === "active") {
          kept[id] = t;
        } else {
          finishedHandlers.delete(id);
        }
      }
      return { transfers: kept };
    });
  },

  clearTransfersForTab: (tabId) => {
    const activeIds: string[] = [];
    set((state) => {
      const kept: Record<string, SFTPTransfer> = {};
      for (const [id, t] of Object.entries(state.transfers)) {
        if (t.tabId !== tabId) {
          kept[id] = t;
        } else {
          if (t.status === "active") {
            activeIds.push(id);
          }
          cancelHandlers.delete(id);
          finishedHandlers.delete(id);
        }
      }
      return { transfers: kept };
    });
    for (const id of activeIds) {
      EventsOff("transfer:progress:" + id);
    }
  },

  failActiveTransfersForSide: (tabId, side, error) => {
    const affected: string[] = [];
    set((state) => {
      let changed = false;
      const next: Record<string, SFTPTransfer> = {};
      for (const [id, t] of Object.entries(state.transfers)) {
        if (
          t.tabId === tabId &&
          t.status === "active" &&
          (t.xferMeta?.srcSide === side || t.xferMeta?.dstSide === side)
        ) {
          affected.push(id);
          next[id] = { ...t, status: "error", error };
          changed = true;
        } else {
          next[id] = t;
        }
      }
      return changed ? { transfers: next } : state;
    });
    for (const id of affected) {
      cancelHandlers.get(id)?.();
      cancelHandlers.delete(id);
      EventsOff("transfer:progress:" + id);
    }
  },

  getSessionTransfers: (sessionId) => {
    return Object.values(get().transfers).filter((t) => t.sessionId === sessionId);
  },

  getTabTransfers: (tabId) => {
    return Object.values(get().transfers).filter((t) => t.tabId === tabId);
  },

  toggleFileManager: (tabId) => {
    set((state) => ({
      fileManagerOpenTabs: {
        ...state.fileManagerOpenTabs,
        [tabId]: !state.fileManagerOpenTabs[tabId],
      },
    }));
  },

  openFileManager: (tabId) => {
    set((state) => {
      if (state.fileManagerOpenTabs[tabId]) return state;
      return {
        fileManagerOpenTabs: { ...state.fileManagerOpenTabs, [tabId]: true },
      };
    });
  },

  setFileManagerPath: (tabId, path) => {
    set((state) => ({
      fileManagerPaths: {
        ...state.fileManagerPaths,
        [tabId]: path,
      },
    }));
  },

  setFileManagerWidth: (width) => {
    set({
      fileManagerWidth: Math.max(MIN_FILE_MANAGER_WIDTH, Math.min(MAX_FILE_MANAGER_WIDTH, width)),
    });
  },

  toggleFolderTree: (sideBySide) => {
    set((state) =>
      sideBySide
        ? { folderTreeVisible: !state.folderTreeVisible }
        : { folderTreeNarrowVisible: !state.folderTreeNarrowVisible }
    );
    saveFolderTreeLayout(get());
  },

  setFolderTreeWidth: (width) => {
    set({ folderTreeWidth: width });
    saveFolderTreeLayout(get());
  },

  setFolderTreeHeight: (height) => {
    set({ folderTreeHeight: height });
    saveFolderTreeLayout(get());
  },
}));

registerTabCloseHook((tab) => {
  if (tab.type !== "terminal") return;
  useSFTPStore.setState((state) => {
    const nextOpenTabs = { ...state.fileManagerOpenTabs };
    delete nextOpenTabs[tab.id];
    const nextPaths = { ...state.fileManagerPaths };
    delete nextPaths[tab.id];
    return {
      fileManagerOpenTabs: nextOpenTabs,
      fileManagerPaths: nextPaths,
    };
  });
});

// SSH terminal tabs flip from connectionId → sessionId once the session establishes.
// Migrate keyed file-manager state across that rename so panels opened during
// connecting stay open after.
registerTabReplaceHook((oldId, newId) => {
  useSFTPStore.setState((state) => {
    const hasOpen = Object.prototype.hasOwnProperty.call(state.fileManagerOpenTabs, oldId);
    const hasPath = Object.prototype.hasOwnProperty.call(state.fileManagerPaths, oldId);
    if (!hasOpen && !hasPath) return state;
    const nextOpenTabs = { ...state.fileManagerOpenTabs };
    if (hasOpen) {
      nextOpenTabs[newId] = nextOpenTabs[oldId];
      delete nextOpenTabs[oldId];
    }
    const nextPaths = { ...state.fileManagerPaths };
    if (hasPath) {
      nextPaths[newId] = nextPaths[oldId];
      delete nextPaths[oldId];
    }
    return {
      fileManagerOpenTabs: nextOpenTabs,
      fileManagerPaths: nextPaths,
    };
  });
});
