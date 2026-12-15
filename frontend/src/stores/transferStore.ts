import { create } from "zustand";
import { toast } from "sonner";
import i18n from "@/i18n";
import { getAssetType } from "@/lib/assetTypes";
import { errorMessage } from "@/lib/errorMessage";
import {
  registerTabCloseHook,
  registerTabRestoreHook,
  useTabStore,
  type Tab,
  type TransferSideMeta,
  type TransferSource,
  type TransferTabMeta,
} from "./tabStore";
import { useAssetStore } from "./assetStore";
import { registerXferRetryResolver, useSFTPStore } from "./sftpStore";
import { xfer_svc } from "../../wailsjs/go/models";
import { DisconnectSSH, OpenTransferSession } from "../../wailsjs/go/ssh/SSH";
import { EventsOff, EventsOn } from "../../wailsjs/runtime/runtime";
import {
  getTransferProvider,
  type SortDir,
  type SortField,
  type TransferEntry,
  type TransferSide,
} from "@/components/transfer/providers";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "disconnected" | "error";

export interface TransferSideRuntime {
  connectionStatus: ConnectionStatus;
  sessionId: string | null;
  /** 仅 SSH 来源有效：true = 复用终端连接，false = 独立连接。 */
  reused: boolean | null;
  connectionError: string | null;
  dir: string;
  homeDir: string | null;
  entries: TransferEntry[];
  loading: boolean;
  error: string | null;
  ossNextCursor: string | null;
  ossTruncated: boolean;
  ossLoadingMore: boolean;
  selectedKeys: string[];
  selectionAnchor: string | null;
  sortField: SortField;
  sortDir: SortDir;
}

export interface TransferTabRuntime {
  activated: boolean;
  restored: boolean;
  activeSide: TransferSide;
  splitRatio: number;
  left: TransferSideRuntime;
  right: TransferSideRuntime;
}

export interface TransferTreePrefs {
  treeWideVisible: boolean;
  treeNarrowVisible: boolean;
  treeWidth: number;
  treeHeight: number | null;
}

export interface TransferClipboard {
  tabId: string;
  side: TransferSide;
  source: TransferSource;
  mode: "copy" | "cut";
  items: TransferEntry[];
}

export interface OpenTransferTabParams {
  assetId: number;
  assetName: string;
  /** 可选：调用方已知资产类型时可传入；缺省时从 assetStore 查出再经资产类型注册表解析能力。 */
  assetType?: string;
  dir?: string;
}

const LAST_LOCAL_DIR_KEY = "opskat:transfer-last-local-dir";
const TREE_PREFS_STORAGE_KEY = "opskat:transfer-folder-tree";
const DEFAULT_TREE_WIDTH = 180;
const MIN_SPLIT_RATIO = 0.25;
const MAX_SPLIT_RATIO = 0.75;

let tabSeq = 0;

/** 每侧递增的操作序号，用来丢弃已过期（切源或关 tab 后才返回）的异步结果。 */
const sideTokens = new Map<string, number>();

function sideTokenKey(tabId: string, side: TransferSide): string {
  return `${tabId}:${side}`;
}

function nextSideToken(tabId: string, side: TransferSide): number {
  const key = sideTokenKey(tabId, side);
  const next = (sideTokens.get(key) ?? 0) + 1;
  sideTokens.set(key, next);
  return next;
}

function isSideTokenCurrent(tabId: string, side: TransferSide, token: number): boolean {
  return sideTokens.get(sideTokenKey(tabId, side)) === token;
}

/** 任务 9 注册队列探针：判断某传输标签页的某一侧是否存在进行中的传输。 */
type SideActiveTransferProbe = (tabId: string, side: TransferSide) => boolean;
let activeTransferProbe: SideActiveTransferProbe | null = null;

export function registerSideActiveTransferProbe(probe: SideActiveTransferProbe | null) {
  activeTransferProbe = probe;
}

export function sameTransferSource(a: TransferSource, b: TransferSource): boolean {
  if (a.kind === "empty" || b.kind === "empty") return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "local") return true;
  return a.assetId === (b as { assetId: number }).assetId;
}

export function formatTransferSourceLabel(source: TransferSource): string {
  switch (source.kind) {
    case "local":
      return i18n.t("transfer.source.local", { defaultValue: "本机" });
    case "empty":
      return i18n.t("transfer.source.unselected", { defaultValue: "请选择来源" });
    case "ssh":
    case "oss":
      return source.assetName;
  }
}

export function formatTransferTabLabel(left: TransferSource, right: TransferSource): string {
  return `${formatTransferSourceLabel(left)} ⇄ ${formatTransferSourceLabel(right)}`;
}

function getLastLocalDir(): string | null {
  try {
    const val = localStorage.getItem(LAST_LOCAL_DIR_KEY);
    return val && val.trim() ? val : null;
  } catch {
    return null;
  }
}

function saveLastLocalDir(dir: string) {
  if (!dir) return;
  try {
    localStorage.setItem(LAST_LOCAL_DIR_KEY, dir);
  } catch {
    /* ignore */
  }
}

function loadTreePrefs(): TransferTreePrefs {
  const defaults: TransferTreePrefs = {
    treeWideVisible: true,
    treeNarrowVisible: false,
    treeWidth: DEFAULT_TREE_WIDTH,
    treeHeight: null,
  };
  try {
    const raw = localStorage.getItem(TREE_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw) as Partial<TransferTreePrefs>;
    return {
      treeWideVisible: typeof saved.treeWideVisible === "boolean" ? saved.treeWideVisible : defaults.treeWideVisible,
      treeNarrowVisible:
        typeof saved.treeNarrowVisible === "boolean" ? saved.treeNarrowVisible : defaults.treeNarrowVisible,
      treeWidth: typeof saved.treeWidth === "number" ? saved.treeWidth : defaults.treeWidth,
      treeHeight: typeof saved.treeHeight === "number" ? saved.treeHeight : defaults.treeHeight,
    };
  } catch {
    return defaults;
  }
}

function saveTreePrefs(prefs: TransferTreePrefs) {
  try {
    localStorage.setItem(TREE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

function createSideRuntime(dir = ""): TransferSideRuntime {
  return {
    connectionStatus: "idle",
    sessionId: null,
    reused: null,
    connectionError: null,
    dir,
    homeDir: null,
    entries: [],
    loading: false,
    error: null,
    ossNextCursor: null,
    ossTruncated: false,
    ossLoadingMore: false,
    selectedKeys: [],
    selectionAnchor: null,
    sortField: "name",
    sortDir: "asc",
  };
}

function createTabRuntime(meta: TransferTabMeta, restored = false): TransferTabRuntime {
  return {
    activated: false,
    restored,
    activeSide: "left",
    splitRatio: 0.5,
    left: createSideRuntime(meta.left.dir),
    right: createSideRuntime(meta.right.dir),
  };
}

function getTransferTabMeta(tabId: string): TransferTabMeta | null {
  const tab = useTabStore.getState().tabs.find((t) => t.id === tabId);
  if (!tab || tab.type !== "transfer") return null;
  return tab.meta as TransferTabMeta;
}

function updateTabSideMeta(tabId: string, side: TransferSide, patch: Partial<TransferSideMeta>) {
  const tab = useTabStore.getState().tabs.find((t) => t.id === tabId);
  if (!tab || tab.type !== "transfer") return;
  const meta = tab.meta as TransferTabMeta;
  const nextMeta: TransferTabMeta = {
    ...meta,
    [side]: { ...meta[side], ...patch },
  };
  useTabStore.getState().updateTab(tabId, {
    label: formatTransferTabLabel(nextMeta.left.source, nextMeta.right.source),
    meta: nextMeta,
  });
}

function findAssetAnchorTabId(tabs: Tab[], assetId: number): string | undefined {
  let anchorId: string | undefined;
  for (const tab of tabs) {
    if (
      (tab.meta.type === "terminal" && tab.meta.assetId === assetId) ||
      (tab.meta.type === "query" && tab.meta.assetId === assetId) ||
      (tab.meta.type === "page" && tab.meta.assetId === assetId)
    ) {
      anchorId = tab.id;
    }
  }
  return anchorId;
}

interface TransferStoreState extends TransferTreePrefs {
  tabs: Record<string, TransferTabRuntime>;
  clipboard: TransferClipboard | null;

  /** 首次激活传输标签页时连接远程来源并加载两侧目录。 */
  activateTab: (tabId: string) => Promise<void>;
  /** 切换某一侧来源：释放旧 SSH 连接、重置目录到起始位置并清空选择。 */
  switchSource: (tabId: string, side: TransferSide, source: TransferSource) => Promise<boolean>;
  /** 重新连接某一侧（SSH 连接失败或断线后）。 */
  reconnectSide: (tabId: string, side: TransferSide) => Promise<void>;
  /** 导航某一侧到目标目录。 */
  navigateSide: (tabId: string, side: TransferSide, dir: string) => Promise<void>;
  /** 导航某一侧到主目录。 */
  goHomeSide: (tabId: string, side: TransferSide) => Promise<void>;
  /** 导航某一侧到上一级目录。 */
  goParentSide: (tabId: string, side: TransferSide) => Promise<void>;
  /** 刷新某一侧当前目录。 */
  refreshSide: (tabId: string, side: TransferSide) => Promise<void>;
  /** 操作完成后刷新当前侧；若其它侧显示同一来源同一目录也一并刷新。 */
  refreshAfterMutation: (tabId: string, side: TransferSide) => Promise<void>;
  /** 刷新所有已激活传输标签页中正在显示 (source, dir) 的侧（跨侧传输完成后调用）。 */
  refreshMatchingLocation: (source: TransferSource, dir: string) => Promise<void>;
  /** 对象存储加载下一页。 */
  loadMoreSide: (tabId: string, side: TransferSide) => Promise<void>;
  /** 设置当前侧。 */
  setActiveSide: (tabId: string, side: TransferSide) => void;
  /** 切换当前侧（Tab 键）。 */
  toggleActiveSide: (tabId: string) => void;
  /** 拖动分隔条调整比例（限制在 25%–75%）。 */
  setSplitRatio: (tabId: string, ratio: number) => void;
  /** 更新排序字段/方向。 */
  setSort: (tabId: string, side: TransferSide, field: SortField) => void;
  /** 单击/多选/范围选中。 */
  selectEntry: (
    tabId: string,
    side: TransferSide,
    key: string,
    mode: "single" | "toggle" | "range",
    orderedKeys?: string[]
  ) => void;
  selectAll: (tabId: string, side: TransferSide) => void;
  clearSelection: (tabId: string, side: TransferSide) => void;
  /** 复制/剪切剪贴板（按侧+来源记录）。 */
  setClipboard: (tabId: string, side: TransferSide, mode: "copy" | "cut", items: TransferEntry[]) => void;
  clearClipboard: () => void;
  /** 目录树宽/窄开合与尺寸偏好。 */
  toggleTreeVisible: (isWide: boolean) => void;
  setTreeWidth: (width: number) => void;
  setTreeHeight: (height: number) => void;
  /** 判断该侧当前是否有进行中的传输。 */
  hasActiveTransfersForSide: (tabId: string, side: TransferSide) => boolean;
  /** 取消涉及该侧的所有进行中传输（切换来源前调用）。 */
  cancelActiveTransfersForSide: (tabId: string, side: TransferSide) => void;
}

export const useTransferStore = create<TransferStoreState>((set, get) => {
  const initialTreePrefs = loadTreePrefs();

  const patchTab = (tabId: string, updater: (tab: TransferTabRuntime) => TransferTabRuntime) => {
    set((state) => {
      const current = state.tabs[tabId];
      if (!current) return state;
      return { tabs: { ...state.tabs, [tabId]: updater(current) } };
    });
  };

  const patchSide = (
    tabId: string,
    side: TransferSide,
    updater: (s: TransferSideRuntime) => Partial<TransferSideRuntime>
  ) => {
    patchTab(tabId, (tab) => ({
      ...tab,
      [side]: { ...tab[side], ...updater(tab[side]) },
    }));
  };

  const releaseSideSession = (tabId: string, side: TransferSide) => {
    const sid = get().tabs[tabId]?.[side]?.sessionId;
    if (!sid) return;
    EventsOff(`ssh:closed:${sid}`);
    patchSide(tabId, side, () => ({ sessionId: null, reused: null }));
    void DisconnectSSH(sid).catch(() => undefined);
  };

  const loadSideDirectory = async (
    tabId: string,
    side: TransferSide,
    dir: string,
    token: number,
    allowAncestorFallback: boolean
  ) => {
    const meta = getTransferTabMeta(tabId);
    const runtime = get().tabs[tabId]?.[side];
    if (!meta || !runtime) return;
    const source = meta[side].source;
    if (source.kind === "empty") return;

    const provider = getTransferProvider(source.kind);
    const ctx = { source, sessionId: runtime.sessionId };

    patchSide(tabId, side, () => ({ loading: true, error: null }));

    const tryList = async (targetDir: string) => {
      const result = await provider.listDir(ctx, targetDir);
      if (!isSideTokenCurrent(tabId, side, token)) return;
      patchSide(tabId, side, () => ({
        dir: targetDir,
        entries: result.entries,
        loading: false,
        error: null,
        ossNextCursor: result.nextCursor ?? null,
        ossTruncated: Boolean(result.truncated),
        ossLoadingMore: false,
      }));
      updateTabSideMeta(tabId, side, { dir: targetDir });
      if (source.kind === "local" && targetDir) {
        saveLastLocalDir(targetDir);
      }
    };

    try {
      await tryList(dir);
    } catch (err) {
      if (!isSideTokenCurrent(tabId, side, token)) return;

      // 恢复出的远程目录若已不存在，逐级回退到最近的仍存在的祖先目录并提示。
      if (allowAncestorFallback && (source.kind === "ssh" || source.kind === "oss")) {
        let candidate = provider.getParentPath(dir);
        while (candidate !== null) {
          try {
            await tryList(candidate);
            if (!isSideTokenCurrent(tabId, side, token)) return;
            toast.info(
              i18n.t("transfer.status.fallbackAncestor", {
                path: candidate,
                defaultValue: `目录不存在，已回到 ${candidate}`,
              })
            );
            return;
          } catch {
            candidate = provider.getParentPath(candidate);
          }
        }
      }

      patchSide(tabId, side, () => ({
        loading: false,
        error: errorMessage(err),
        entries: [],
      }));
    }
  };

  const initSide = async (tabId: string, side: TransferSide, allowAncestorFallback = false) => {
    const meta = getTransferTabMeta(tabId);
    if (!meta) return;
    const source = meta[side].source;
    const token = nextSideToken(tabId, side);

    if (source.kind === "empty") {
      patchSide(tabId, side, () => ({
        connectionStatus: "idle",
        connectionError: null,
        sessionId: null,
        reused: null,
        dir: "",
        entries: [],
        loading: false,
        error: null,
        selectedKeys: [],
        selectionAnchor: null,
      }));
      return;
    }

    const provider = getTransferProvider(source.kind);

    if (source.kind === "ssh") {
      patchSide(tabId, side, () => ({
        connectionStatus: "connecting",
        connectionError: null,
        error: null,
        loading: false,
      }));

      let info: { sessionId: string; reused: boolean };
      try {
        info = await OpenTransferSession(source.assetId);
      } catch (err) {
        if (!isSideTokenCurrent(tabId, side, token)) return;
        patchSide(tabId, side, () => ({
          connectionStatus: "error",
          connectionError: errorMessage(err),
          sessionId: null,
          reused: null,
        }));
        return;
      }

      if (!isSideTokenCurrent(tabId, side, token) || !get().tabs[tabId]) {
        void DisconnectSSH(info.sessionId).catch(() => undefined);
        return;
      }

      const sid = info.sessionId;
      patchSide(tabId, side, () => ({
        connectionStatus: "connected",
        sessionId: sid,
        reused: info.reused,
        connectionError: null,
      }));

      EventsOn(`ssh:closed:${sid}`, () => {
        const curSid = get().tabs[tabId]?.[side]?.sessionId;
        if (curSid !== sid) return;
        EventsOff(`ssh:closed:${sid}`);
        patchSide(tabId, side, () => ({
          connectionStatus: "disconnected",
          sessionId: null,
          loading: false,
        }));
        useSFTPStore.getState().failActiveTransfersForSide(tabId, side, i18n.t("transfer.connection.disconnected"));
      });

      const desiredDir = getTransferTabMeta(tabId)?.[side].dir ?? "";
      let targetDir = desiredDir;
      try {
        const home = await provider.getHomeDir({ source, sessionId: sid });
        if (!isSideTokenCurrent(tabId, side, token)) return;
        patchSide(tabId, side, () => ({ homeDir: home }));
        if (!targetDir) {
          targetDir = home;
        }
      } catch (err) {
        if (!isSideTokenCurrent(tabId, side, token)) return;
        if (!targetDir) {
          patchSide(tabId, side, () => ({
            loading: false,
            error: errorMessage(err),
          }));
          return;
        }
      }

      await loadSideDirectory(tabId, side, targetDir, token, allowAncestorFallback);
      return;
    }

    if (source.kind === "local") {
      patchSide(tabId, side, () => ({
        connectionStatus: "connected",
        connectionError: null,
      }));
      const desiredDir = getTransferTabMeta(tabId)?.[side].dir ?? "";
      let targetDir = desiredDir;
      if (!targetDir) {
        patchSide(tabId, side, () => ({ loading: true, error: null }));
        try {
          const home = await provider.getHomeDir({ source });
          if (!isSideTokenCurrent(tabId, side, token)) return;
          patchSide(tabId, side, () => ({ homeDir: home }));
          targetDir = home;
        } catch (err) {
          if (!isSideTokenCurrent(tabId, side, token)) return;
          // HomeDir 失败必须按错误处理显示在该侧，不兜底成 "/"。
          patchSide(tabId, side, () => ({
            loading: false,
            error: errorMessage(err),
            entries: [],
          }));
          return;
        }
      } else {
        // 已有初始目录时后台记录 homeDir 供「主目录」按钮使用
        void provider
          .getHomeDir({ source })
          .then((home) => {
            if (isSideTokenCurrent(tabId, side, token)) {
              patchSide(tabId, side, () => ({ homeDir: home }));
            }
          })
          .catch(() => undefined);
      }

      await loadSideDirectory(tabId, side, targetDir, token, false);
      return;
    }

    // OSS 来源
    patchSide(tabId, side, () => ({
      connectionStatus: "connected",
      connectionError: null,
      homeDir: "/",
    }));
    const targetDir = getTransferTabMeta(tabId)?.[side].dir || "/";
    await loadSideDirectory(tabId, side, targetDir, token, allowAncestorFallback);
  };

  return {
    ...initialTreePrefs,
    tabs: {},
    clipboard: null,

    activateTab: async (tabId) => {
      const meta = getTransferTabMeta(tabId);
      if (!meta) return;

      let runtime = get().tabs[tabId];
      if (!runtime) {
        runtime = createTabRuntime(meta, false);
        set((state) => ({ tabs: { ...state.tabs, [tabId]: runtime! } }));
      }
      if (runtime.activated) return;

      // 若恢复时资产尚未加载，激活时再校验一次来源资产是否被删除
      validateRestoredTabAssets(tabId);

      const wasRestored = runtime.restored;
      patchTab(tabId, (tab) => ({ ...tab, activated: true, restored: false }));

      await Promise.all([initSide(tabId, "left", wasRestored), initSide(tabId, "right", wasRestored)]);
    },

    switchSource: async (tabId, side, nextSource) => {
      const meta = getTransferTabMeta(tabId);
      if (!meta) return false;
      const otherSide: TransferSide = side === "left" ? "right" : "left";
      if (sameTransferSource(nextSource, meta[otherSide].source)) {
        return false;
      }

      releaseSideSession(tabId, side);
      const startDir = nextSource.kind === "oss" ? "/" : "";

      // 切换来源时清空该侧的剪贴板标记
      const clip = get().clipboard;
      if (clip && clip.tabId === tabId && clip.side === side) {
        set({ clipboard: null });
      }

      patchSide(tabId, side, () => ({
        ...createSideRuntime(startDir),
      }));
      updateTabSideMeta(tabId, side, { source: nextSource, dir: startDir });

      await initSide(tabId, side, false);
      return true;
    },

    reconnectSide: async (tabId, side) => {
      releaseSideSession(tabId, side);
      await initSide(tabId, side, false);
    },

    navigateSide: async (tabId, side, dir) => {
      const meta = getTransferTabMeta(tabId);
      const runtime = get().tabs[tabId]?.[side];
      if (!meta || !runtime) return;
      const source = meta[side].source;
      if (source.kind === "empty") return;

      const provider = getTransferProvider(source.kind);
      const normalized = provider.normalizePath(runtime.dir, dir);
      const token = nextSideToken(tabId, side);

      patchSide(tabId, side, () => ({
        selectedKeys: [],
        selectionAnchor: null,
      }));
      await loadSideDirectory(tabId, side, normalized, token, false);
    },

    goHomeSide: async (tabId, side) => {
      const meta = getTransferTabMeta(tabId);
      const runtime = get().tabs[tabId]?.[side];
      if (!meta || !runtime) return;
      const source = meta[side].source;
      if (source.kind === "empty") return;

      const provider = getTransferProvider(source.kind);
      const token = nextSideToken(tabId, side);
      let home = runtime.homeDir;
      if (!home) {
        patchSide(tabId, side, () => ({ loading: true, error: null }));
        try {
          home = await provider.getHomeDir({ source, sessionId: runtime.sessionId });
          if (!isSideTokenCurrent(tabId, side, token)) return;
          patchSide(tabId, side, () => ({ homeDir: home }));
        } catch (err) {
          if (!isSideTokenCurrent(tabId, side, token)) return;
          patchSide(tabId, side, () => ({ loading: false, error: errorMessage(err) }));
          return;
        }
      }

      patchSide(tabId, side, () => ({
        selectedKeys: [],
        selectionAnchor: null,
      }));
      await loadSideDirectory(tabId, side, home, token, false);
    },

    goParentSide: async (tabId, side) => {
      const meta = getTransferTabMeta(tabId);
      const runtime = get().tabs[tabId]?.[side];
      if (!meta || !runtime) return;
      const source = meta[side].source;
      if (source.kind === "empty") return;

      const provider = getTransferProvider(source.kind);
      const parent = provider.getParentPath(runtime.dir);
      if (parent === null) return;

      const token = nextSideToken(tabId, side);
      patchSide(tabId, side, () => ({
        selectedKeys: [],
        selectionAnchor: null,
      }));
      await loadSideDirectory(tabId, side, parent, token, false);
    },

    refreshSide: async (tabId, side) => {
      const meta = getTransferTabMeta(tabId);
      const runtime = get().tabs[tabId]?.[side];
      if (!meta || !runtime) return;
      const source = meta[side].source;
      if (source.kind === "empty") return;

      if (source.kind === "local" && !runtime.dir && runtime.error) {
        await initSide(tabId, side, false);
        return;
      }

      const token = nextSideToken(tabId, side);
      await loadSideDirectory(tabId, side, runtime.dir, token, false);
    },

    refreshAfterMutation: async (tabId, side) => {
      const meta = getTransferTabMeta(tabId);
      const runtime = get().tabs[tabId]?.[side];
      if (!meta || !runtime) return;
      const source = meta[side].source;
      const dir = runtime.dir;

      const refreshes: Promise<void>[] = [get().refreshSide(tabId, side)];
      // 若同标签页另一侧或其它传输标签页的某一侧显示同一来源同一目录，一并刷新
      const allTabs = useTabStore.getState().tabs;
      for (const tab of allTabs) {
        if (tab.type !== "transfer") continue;
        const otherMeta = tab.meta as TransferTabMeta;
        const otherRuntime = get().tabs[tab.id];
        if (!otherRuntime?.activated) continue;
        for (const s of ["left", "right"] as const) {
          if (tab.id === tabId && s === side) continue;
          if (sameTransferSource(otherMeta[s].source, source) && otherRuntime[s].dir === dir) {
            refreshes.push(get().refreshSide(tab.id, s));
          }
        }
      }
      await Promise.all(refreshes);
    },

    refreshMatchingLocation: async (source, dir) => {
      if (source.kind === "empty") return;
      const refreshes: Promise<void>[] = [];
      const allTabs = useTabStore.getState().tabs;
      for (const tab of allTabs) {
        if (tab.type !== "transfer") continue;
        const otherMeta = tab.meta as TransferTabMeta;
        const otherRuntime = get().tabs[tab.id];
        if (!otherRuntime?.activated) continue;
        for (const s of ["left", "right"] as const) {
          if (sameTransferSource(otherMeta[s].source, source) && otherRuntime[s].dir === dir) {
            refreshes.push(get().refreshSide(tab.id, s));
          }
        }
      }
      await Promise.all(refreshes);
    },

    loadMoreSide: async (tabId, side) => {
      const meta = getTransferTabMeta(tabId);
      const runtime = get().tabs[tabId]?.[side];
      if (!meta || !runtime) return;
      if (!runtime.ossTruncated || !runtime.ossNextCursor || runtime.ossLoadingMore) return;
      const source = meta[side].source;
      if (source.kind === "empty") return;

      const provider = getTransferProvider(source.kind);
      const token = sideTokens.get(sideTokenKey(tabId, side)) ?? 0;
      patchSide(tabId, side, () => ({ ossLoadingMore: true }));
      try {
        const res = await provider.listDir(
          { source, sessionId: runtime.sessionId },
          runtime.dir,
          runtime.ossNextCursor
        );
        if (!isSideTokenCurrent(tabId, side, token)) return;
        patchSide(tabId, side, (s) => {
          const existingPaths = new Set(s.entries.map((e) => e.path));
          const appended = res.entries.filter((e) => !existingPaths.has(e.path));
          return {
            entries: [...s.entries, ...appended],
            ossNextCursor: res.nextCursor ?? null,
            ossTruncated: Boolean(res.truncated),
            ossLoadingMore: false,
          };
        });
      } catch (err) {
        if (!isSideTokenCurrent(tabId, side, token)) return;
        patchSide(tabId, side, () => ({ ossLoadingMore: false }));
        toast.error(errorMessage(err));
      }
    },

    setActiveSide: (tabId, side) => {
      patchTab(tabId, (tab) => (tab.activeSide === side ? tab : { ...tab, activeSide: side }));
    },

    toggleActiveSide: (tabId) => {
      patchTab(tabId, (tab) => ({ ...tab, activeSide: tab.activeSide === "left" ? "right" : "left" }));
    },

    setSplitRatio: (tabId, ratio) => {
      const clamped = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, ratio));
      patchTab(tabId, (tab) => ({ ...tab, splitRatio: clamped }));
    },

    setSort: (tabId, side, field) => {
      patchSide(tabId, side, (s) => {
        if (s.sortField === field) {
          return { sortDir: s.sortDir === "asc" ? "desc" : "asc" };
        }
        return { sortField: field, sortDir: "asc" };
      });
    },

    selectEntry: (tabId, side, key, mode, orderedKeys) => {
      patchSide(tabId, side, (s) => {
        if (mode === "single") {
          return { selectedKeys: [key], selectionAnchor: key };
        }
        if (mode === "toggle") {
          const exists = s.selectedKeys.includes(key);
          const next = exists ? s.selectedKeys.filter((k) => k !== key) : [...s.selectedKeys, key];
          return { selectedKeys: next, selectionAnchor: key };
        }
        // range
        const list = orderedKeys ?? s.entries.map((e) => e.path);
        const anchor = s.selectionAnchor ?? key;
        const startIdx = list.indexOf(anchor);
        const endIdx = list.indexOf(key);
        if (startIdx === -1 || endIdx === -1) {
          return { selectedKeys: [key], selectionAnchor: key };
        }
        const [from, to] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
        return { selectedKeys: list.slice(from, to + 1), selectionAnchor: anchor };
      });
    },

    selectAll: (tabId, side) => {
      patchSide(tabId, side, (s) => ({
        selectedKeys: s.entries.map((e) => e.path),
        selectionAnchor: s.entries[0]?.path ?? null,
      }));
    },

    clearSelection: (tabId, side) => {
      patchSide(tabId, side, () => ({ selectedKeys: [], selectionAnchor: null }));
    },

    setClipboard: (tabId, side, mode, items) => {
      const meta = getTransferTabMeta(tabId);
      if (!meta || items.length === 0) return;
      set({
        clipboard: {
          tabId,
          side,
          source: meta[side].source,
          mode,
          items,
        },
      });
    },

    clearClipboard: () => {
      set({ clipboard: null });
    },

    toggleTreeVisible: (isWide) => {
      set((state) => {
        const next: TransferTreePrefs = {
          treeWideVisible: isWide ? !state.treeWideVisible : state.treeWideVisible,
          treeNarrowVisible: isWide ? state.treeNarrowVisible : !state.treeNarrowVisible,
          treeWidth: state.treeWidth,
          treeHeight: state.treeHeight,
        };
        saveTreePrefs(next);
        return next;
      });
    },

    setTreeWidth: (width) => {
      set((state) => {
        const next: TransferTreePrefs = {
          treeWideVisible: state.treeWideVisible,
          treeNarrowVisible: state.treeNarrowVisible,
          treeWidth: width,
          treeHeight: state.treeHeight,
        };
        saveTreePrefs(next);
        return next;
      });
    },

    setTreeHeight: (height) => {
      set((state) => {
        const next: TransferTreePrefs = {
          treeWideVisible: state.treeWideVisible,
          treeNarrowVisible: state.treeNarrowVisible,
          treeWidth: state.treeWidth,
          treeHeight: height,
        };
        saveTreePrefs(next);
        return next;
      });
    },

    hasActiveTransfersForSide: (tabId, side) => {
      if (activeTransferProbe) return activeTransferProbe(tabId, side);
      const transfers = useSFTPStore.getState().getTabTransfers(tabId);
      return transfers.some(
        (tr) => tr.status === "active" && (tr.xferMeta?.srcSide === side || tr.xferMeta?.dstSide === side)
      );
    },

    cancelActiveTransfersForSide: (tabId, side) => {
      const sftp = useSFTPStore.getState();
      const transfers = sftp.getTabTransfers(tabId);
      for (const tr of transfers) {
        if (tr.status === "active" && (tr.xferMeta?.srcSide === side || tr.xferMeta?.dstSide === side)) {
          sftp.cancelTransfer(tr.transferId);
        }
      }
    },
  };
});

/**
 * 校验恢复的传输标签页中引用的资产是否仍然存在；
 * 若已删除，则该侧回退到本机（另一侧已是本机时回退到空来源选择状态）。
 */
function validateRestoredTabAssets(tabId: string) {
  const { assets, initialized } = useAssetStore.getState();
  if (!initialized && assets.length === 0) return;

  const tab = useTabStore.getState().tabs.find((t) => t.id === tabId);
  if (!tab || tab.type !== "transfer") return;

  const meta = tab.meta as TransferTabMeta;
  const assetIds = new Set(assets.map((a) => a.ID));

  let left: TransferSideMeta = meta.left;
  let right: TransferSideMeta = meta.right;
  let changed = false;

  const isDeletedRemote = (s: TransferSource): boolean =>
    (s.kind === "ssh" || s.kind === "oss") && !assetIds.has(s.assetId);

  if (isDeletedRemote(left.source)) {
    const otherIsLocal = right.source.kind === "local";
    left = { source: otherIsLocal ? { kind: "empty" } : { kind: "local" }, dir: "" };
    changed = true;
  }

  if (isDeletedRemote(right.source)) {
    const otherIsLocal = left.source.kind === "local";
    right = { source: otherIsLocal ? { kind: "empty" } : { kind: "local" }, dir: "" };
    changed = true;
  }

  if (changed) {
    const nextMeta: TransferTabMeta = { type: "transfer", left, right };
    useTabStore.getState().updateTab(tabId, {
      label: formatTransferTabLabel(left.source, right.source),
      meta: nextMeta,
    });
    useTransferStore.setState((state) => {
      const current = state.tabs[tabId];
      if (!current) return state;
      return {
        tabs: {
          ...state.tabs,
          [tabId]: {
            ...current,
            left: { ...current.left, dir: left.dir },
            right: { ...current.right, dir: right.dir },
          },
        },
      };
    });
  }
}

/**
 * 打开或聚焦文件传输标签页：
 * - 来源种类由资产类型注册能力 `transferSourceKind` 决定，不在共享代码里比较类型字符串。
 * - 若已有传输标签页的任一侧是该资产，则激活它（带 dir 时该侧跳到 dir）。
 * - 否则新建「左=本机、右=该资产」，插在该资产已打开的标签页之后（没有则末尾）并激活。
 */
export function openTransferTab(params: OpenTransferTabParams): string | null {
  const { assetId, assetName, assetType, dir } = params;
  const asset = useAssetStore.getState().assets.find((a) => a.ID === assetId);
  const resolvedType = asset?.Type ?? assetType;
  const sourceKind = resolvedType ? getAssetType(resolvedType)?.transferSourceKind : undefined;
  if (!sourceKind) return null;

  const targetSource: TransferSource = { kind: sourceKind, assetId, assetName };
  const tabStore = useTabStore.getState();

  for (const tab of tabStore.tabs) {
    if (tab.type !== "transfer") continue;
    const meta = tab.meta as TransferTabMeta;
    const matchedSide: TransferSide | null = sameTransferSource(meta.left.source, targetSource)
      ? "left"
      : sameTransferSource(meta.right.source, targetSource)
        ? "right"
        : null;
    if (matchedSide) {
      tabStore.activateTab(tab.id);
      if (dir !== undefined) {
        updateTabSideMeta(tab.id, matchedSide, { dir });
        const runtime = useTransferStore.getState().tabs[tab.id];
        if (runtime?.activated) {
          void useTransferStore.getState().navigateSide(tab.id, matchedSide, dir);
        } else if (runtime) {
          useTransferStore.setState((state) => ({
            tabs: {
              ...state.tabs,
              [tab.id]: {
                ...state.tabs[tab.id],
                [matchedSide]: { ...state.tabs[tab.id][matchedSide], dir },
              },
            },
          }));
        }
      }
      return tab.id;
    }
  }

  const left: TransferSideMeta = {
    source: { kind: "local" },
    dir: getLastLocalDir() ?? "",
  };
  const right: TransferSideMeta = {
    source: targetSource,
    dir: dir ?? (sourceKind === "oss" ? "/" : ""),
  };
  const meta: TransferTabMeta = { type: "transfer", left, right };
  const id = `transfer-${Date.now()}-${++tabSeq}`;
  const anchorId = findAssetAnchorTabId(tabStore.tabs, assetId);

  tabStore.openTab(
    {
      id,
      type: "transfer",
      label: formatTransferTabLabel(left.source, right.source),
      meta,
    },
    true,
    anchorId
  );

  useTransferStore.setState((state) => ({
    tabs: {
      ...state.tabs,
      [id]: createTabRuntime(meta, false),
    },
  }));

  return id;
}

/** 恢复钩子逻辑（导出供测试直接验证）。 */
export function restoreTransferTabs(tabs: Tab[]) {
  if (tabs.length === 0) return;

  const runtimePatch: Record<string, TransferTabRuntime> = {};
  for (const tab of tabs) {
    if (tab.type !== "transfer") continue;
    const meta = tab.meta as TransferTabMeta;
    runtimePatch[tab.id] = createTabRuntime(meta, true);
  }

  useTransferStore.setState((state) => ({
    tabs: { ...state.tabs, ...runtimePatch },
  }));

  for (const tab of tabs) {
    if (tab.type !== "transfer") continue;
    validateRestoredTabAssets(tab.id);
  }
}

registerTabRestoreHook("transfer", restoreTransferTabs);

registerXferRetryResolver((tabId, retry) => {
  const meta = getTransferTabMeta(tabId);
  const runtime = useTransferStore.getState().tabs[tabId];
  if (!meta || !runtime) {
    throw new Error(i18n.t("transfer.error.sideNotConnected"));
  }

  const resolveEndpoint = (
    ep: xfer_svc.Source,
    side: TransferSide,
    expectedSource: TransferSource
  ): xfer_svc.Source => {
    if (ep.kind !== "ssh") return ep;
    const currentSource = meta[side].source;
    const sideRuntime = runtime[side];
    if (
      !sameTransferSource(currentSource, expectedSource) ||
      sideRuntime.connectionStatus !== "connected" ||
      !sideRuntime.sessionId
    ) {
      throw new Error(i18n.t("transfer.error.sideNotConnected"));
    }
    return xfer_svc.Source.createFrom({ ...ep, sessionId: sideRuntime.sessionId });
  };

  return xfer_svc.StartTransferRequest.createFrom({
    ...retry.request,
    src: resolveEndpoint(retry.request.src, retry.xferMeta.srcSide, retry.xferMeta.srcSource),
    dst: resolveEndpoint(retry.request.dst, retry.xferMeta.dstSide, retry.xferMeta.dstSource),
  });
});

registerTabCloseHook((tab) => {
  if (tab.type !== "transfer") return;
  const runtime = useTransferStore.getState().tabs[tab.id];

  // 取消该传输标签页所有进行中的跨来源传输并清理队列记录
  const sftp = useSFTPStore.getState();
  for (const tr of sftp.getTabTransfers(tab.id)) {
    if (tr.status === "active") {
      sftp.cancelTransfer(tr.transferId);
    }
  }
  sftp.clearTransfersForTab(tab.id);

  if (!runtime) return;

  // 使在途异步请求全部失效并释放该 tab 持有的全部 SSH 会话
  nextSideToken(tab.id, "left");
  nextSideToken(tab.id, "right");

  for (const side of ["left", "right"] as const) {
    const sid = runtime[side].sessionId;
    if (sid) {
      EventsOff(`ssh:closed:${sid}`);
      void DisconnectSSH(sid).catch(() => undefined);
    }
  }

  useTransferStore.setState((state) => {
    const next = { ...state.tabs };
    delete next[tab.id];
    const nextClipboard = state.clipboard?.tabId === tab.id ? null : state.clipboard;
    return { tabs: next, clipboard: nextClipboard };
  });
});

export function __resetTransferStoreForTest() {
  sideTokens.clear();
  activeTransferProbe = null;
  useTransferStore.setState({
    ...loadTreePrefs(),
    tabs: {},
    clipboard: null,
  });
}
