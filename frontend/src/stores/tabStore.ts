import { create } from "zustand";
import { useRecentAssetStore } from "./recentAssetStore";
import { useSettingsUiStore, type SettingsTab } from "./settingsUiStore";

// === Tab Types ===

export type TabType = "terminal" | "ai" | "query" | "page" | "info" | "editor" | "transfer";

export interface TerminalTabMeta {
  type: "terminal";
  assetId: number;
  assetName: string;
  assetIcon: string;
  host: string;
  port: number;
  username: string;
}

export interface AITabMeta {
  type: "ai";
  conversationId: number | null;
  title: string;
}

export interface QueryTabMeta {
  type: "query";
  assetId: number;
  assetName: string;
  assetIcon: string;
  assetType: "database" | "redis" | "mongodb" | "kafka" | "k8s" | "etcd" | "oss";
  driver?: string;
  defaultDatabase?: string;
  redisDatabase?: number;
  redisScanPageSize?: number;
  redisKeySeparator?: string;
  /** Redis deployment mode from the asset config (`mode`); absent/undefined means standalone. */
  redisMode?: "standalone" | "cluster" | "sentinel";
}

export interface PageTabMeta {
  type: "page";
  pageId: string;
  extensionName?: string;
  assetId?: number;
}

export interface InfoTabMeta {
  type: "info";
  targetType: "asset" | "group";
  targetId: number;
  name: string;
  icon?: string;
}

/** 内置编辑器承载的远程文件 tab：sessionId 是 external-edit 会话，不是 SSH 会话。 */
export interface EditorTabMeta {
  type: "editor";
  sessionId: string;
  assetId: number;
  assetName: string;
  remotePath: string;
}

/** 文件传输标签页的一侧来源。 */
export type TransferSource =
  | { kind: "local" }
  | { kind: "ssh"; assetId: number; assetName: string }
  | { kind: "oss"; assetId: number; assetName: string }
  | { kind: "empty" };

export interface TransferSideMeta {
  source: TransferSource;
  dir: string;
}

/** 文件传输标签页元数据：持久化左右两侧来源与当前目录。 */
export interface TransferTabMeta {
  type: "transfer";
  left: TransferSideMeta;
  right: TransferSideMeta;
}

export type TabMeta =
  TerminalTabMeta | AITabMeta | QueryTabMeta | PageTabMeta | InfoTabMeta | EditorTabMeta | TransferTabMeta;

export interface Tab {
  id: string;
  type: TabType;
  label: string;
  icon?: string;
  iconColor?: string;
  meta: TabMeta;
}

// === Close Hook ===

type TabCloseHook = (tab: Tab) => void;
const closeHooks: TabCloseHook[] = [];

export function registerTabCloseHook(hook: TabCloseHook) {
  closeHooks.push(hook);
}

// === Close Impact ===

/** 关闭一个 tab 会带来的损失：会被断开的会话数、会被中断的在途传输数。 */
export interface TabCloseImpact {
  sessions: number;
  transfers: number;
}

type TabCloseImpactProbe = (tab: Tab) => TabCloseImpact;
const closeImpactProbes: TabCloseImpactProbe[] = [];

/** 由持有会话 / 传输的 store 侧注册；tabStore 自己不依赖这些 store（它们反过来依赖 tabStore）。 */
export function registerTabCloseImpact(probe: TabCloseImpactProbe) {
  closeImpactProbes.push(probe);
}

export type CloseAction =
  { kind: "tab"; id: string } | { kind: "all" } | { kind: "others" | "left" | "right"; id: string };

export interface PendingCloseConfirm extends TabCloseImpact {
  action: CloseAction;
}

// === Replace Hook ===

type TabReplaceHook = (oldId: string, newId: string) => void;
const replaceHooks: TabReplaceHook[] = [];

export function registerTabReplaceHook(hook: TabReplaceHook) {
  replaceHooks.push(hook);
}

// === Restore Hook ===

type TabRestoreHook = (tabs: Tab[]) => void;
const restoreHooks: Map<TabType, TabRestoreHook[]> = new Map();
let _restoreComplete = false;

/**
 * Register a hook that fires after tabs are restored from localStorage.
 * The hook is always called (even with an empty array if no tabs of that type exist).
 * If restore already completed, the hook is called immediately.
 */
export function registerTabRestoreHook(tabType: TabType, hook: TabRestoreHook) {
  if (!restoreHooks.has(tabType)) {
    restoreHooks.set(tabType, []);
  }
  restoreHooks.get(tabType)!.push(hook);

  // If restore already happened, call immediately
  if (_restoreComplete) {
    const tabs = useTabStore.getState().tabs.filter((t) => t.type === tabType);
    hook(tabs);
  }
}

function _fireRestoreHooks() {
  _restoreComplete = true;
  const allTabs = useTabStore.getState().tabs;
  for (const [type, hooks] of restoreHooks) {
    const tabs = allTabs.filter((t) => t.type === type);
    for (const hook of hooks) {
      hook(tabs);
    }
  }
}

// === Store ===

interface TabStoreState {
  tabs: Tab[];
  activeTabId: string | null;
  /** 有未落盘改动的 tab；关闭这些 tab 前必须先向用户确认。 */
  unsavedTabIds: string[];
  /** closeTab 因未保存改动被拦下的 tab，由承载该 tab 的界面弹出确认。 */
  pendingCloseTabId: string | null;
  /** 本次启动从 localStorage 恢复出来的 tab；恢复态需要重新校验远端。 */
  restoredTabIds: string[];
  /** 关闭会断开会话 / 中断传输时先挂起的动作，由 TabCloseConfirmHost 弹出确认。 */
  closeConfirm: PendingCloseConfirm | null;

  openTab: (tab: Tab, activate?: boolean, insertAfterId?: string) => void;
  closeTab: (id: string) => void;
  /** 用户已经就未保存改动做出决定后，跳过确认直接关闭。 */
  forceCloseTab: (id: string) => void;
  setTabUnsaved: (id: string, unsaved: boolean) => void;
  cancelPendingClose: () => void;
  activateTab: (id: string) => void;
  updateTab: (id: string, patch: Partial<Pick<Tab, "label" | "icon" | "iconColor" | "meta">>) => void;
  replaceTabId: (oldId: string, newId: string) => void;
  reorderTab: (fromId: string, toId: string) => void;
  moveTabTo: (id: string, toIndex: number) => void;
  closeOtherTabs: (id: string) => void;
  closeLeftTabs: (id: string) => void;
  closeRightTabs: (id: string) => void;
  closeAllTabs: () => void;
  confirmClose: () => void;
  cancelCloseConfirm: () => void;
}

export const useTabStore = create<TabStoreState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  unsavedTabIds: [],
  pendingCloseTabId: null,
  restoredTabIds: [],
  closeConfirm: null,

  openTab: (tab, activate = true, insertAfterId) => {
    const { tabs } = get();
    const existing = tabs.find((t) => t.id === tab.id);
    if (existing) {
      if (activate) set({ activeTabId: tab.id });
      return;
    }
    set((s) => {
      const nextTabs = [...s.tabs];
      if (insertAfterId) {
        const anchorIdx = nextTabs.findIndex((t) => t.id === insertAfterId);
        if (anchorIdx !== -1) {
          nextTabs.splice(anchorIdx + 1, 0, tab);
        } else {
          nextTabs.push(tab);
        }
      } else {
        nextTabs.push(tab);
      }
      return {
        tabs: nextTabs,
        activeTabId: activate ? tab.id : s.activeTabId,
      };
    });
    // Record recently opened asset (terminal/query/page carry assetId; info uses targetId for assets)
    const { meta } = tab;
    let assetId = 0;
    if (meta.type === "terminal" || meta.type === "query") {
      assetId = meta.assetId;
    } else if (meta.type === "page" && meta.assetId != null) {
      assetId = meta.assetId;
    } else if (meta.type === "info" && meta.targetType === "asset") {
      assetId = meta.targetId;
    }
    if (assetId > 0) {
      useRecentAssetStore.getState().touch(assetId);
    }
  },

  closeTab: (id) => requestClose({ kind: "tab", id }),

  forceCloseTab: (id) => {
    const { tabs, activeTabId } = get();
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;

    const tab = tabs[idx];
    // Notify business stores
    for (const hook of closeHooks) {
      hook(tab);
    }

    const newTabs = tabs.filter((t) => t.id !== id);
    let newActiveId = activeTabId;
    if (activeTabId === id) {
      // Activate neighbor
      if (newTabs.length === 0) {
        newActiveId = null;
      } else if (idx < newTabs.length) {
        newActiveId = newTabs[idx].id;
      } else {
        newActiveId = newTabs[newTabs.length - 1].id;
      }
    }
    set((s) => ({
      tabs: newTabs,
      activeTabId: newActiveId,
      unsavedTabIds: s.unsavedTabIds.filter((tabId) => tabId !== id),
      pendingCloseTabId: s.pendingCloseTabId === id ? null : s.pendingCloseTabId,
    }));
  },

  setTabUnsaved: (id, unsaved) => {
    set((s) => {
      const has = s.unsavedTabIds.includes(id);
      if (has === unsaved) return s;
      return {
        unsavedTabIds: unsaved ? [...s.unsavedTabIds, id] : s.unsavedTabIds.filter((tabId) => tabId !== id),
      };
    });
  },

  cancelPendingClose: () => set({ pendingCloseTabId: null }),

  activateTab: (id) => {
    set({ activeTabId: id });
  },

  updateTab: (id, patch) => {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    }));
  },

  replaceTabId: (oldId, newId) => {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === oldId ? { ...t, id: newId } : t)),
      activeTabId: s.activeTabId === oldId ? newId : s.activeTabId,
    }));
    for (const hook of replaceHooks) hook(oldId, newId);
  },

  reorderTab: (fromId, toId) => {
    const { tabs } = get();
    const fromIdx = tabs.findIndex((t) => t.id === fromId);
    const toIdx = tabs.findIndex((t) => t.id === toId);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
    const next = [...tabs];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    set({ tabs: next });
  },

  moveTabTo: (id, toIndex) => {
    const { tabs } = get();
    const fromIdx = tabs.findIndex((t) => t.id === id);
    if (fromIdx === -1 || fromIdx === toIndex) return;
    const clamped = Math.max(0, Math.min(toIndex, tabs.length - 1));
    const next = [...tabs];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(clamped, 0, moved);
    set({ tabs: next });
  },

  closeOtherTabs: (id) => requestClose({ kind: "others", id }),
  closeLeftTabs: (id) => requestClose({ kind: "left", id }),
  closeRightTabs: (id) => requestClose({ kind: "right", id }),
  closeAllTabs: () => requestClose({ kind: "all" }),

  confirmClose: () => {
    const pending = get().closeConfirm;
    if (!pending) return;
    set({ closeConfirm: null });
    runClose(pending.action);
  },

  cancelCloseConfirm: () => set({ closeConfirm: null }),
}));

function closeTargets(state: TabStoreState, action: CloseAction): Tab[] {
  if (action.kind === "all") return state.tabs;
  const idx = state.tabs.findIndex((t) => t.id === action.id);
  if (idx === -1) return [];
  switch (action.kind) {
    case "tab":
      return [state.tabs[idx]];
    case "others":
      return state.tabs.filter((t) => t.id !== action.id);
    case "left":
      return state.tabs.slice(0, idx);
    case "right":
      return state.tabs.slice(idx + 1);
  }
}

function sumImpact(tabs: Tab[]): TabCloseImpact {
  const total = { sessions: 0, transfers: 0 };
  for (const tab of tabs) {
    for (const probe of closeImpactProbes) {
      const impact = probe(tab);
      total.sessions += impact.sessions;
      total.transfers += impact.transfers;
    }
  }
  return total;
}

/**
 * 关闭入口：会断开会话 / 中断传输时先挂起等确认（批量关闭任何一项有损失即确认，单个 tab 只在有在途传输时确认）；
 * 否则直接执行。未保存改动的确认留给 runClose 之后的既有流程，两者先后出现、不会叠在一起。
 * 未保存的 tab 不会被批量关闭，所以不计入损失。
 */
function requestClose(action: CloseAction) {
  const state = useTabStore.getState();
  const unsaved = new Set(state.unsavedTabIds);
  const impact = sumImpact(closeTargets(state, action).filter((t) => !unsaved.has(t.id)));
  const needsConfirm = action.kind === "tab" ? impact.transfers > 0 : impact.sessions > 0 || impact.transfers > 0;
  if (needsConfirm) {
    useTabStore.setState({ closeConfirm: { action, ...impact } });
    return;
  }
  runClose(action);
}

function runClose(action: CloseAction) {
  const state = useTabStore.getState();
  switch (action.kind) {
    case "tab": {
      // 有未保存改动时不关：把 tab 切到前台，由承载它的界面接管「保存 / 不保存 / 取消」的决定。
      if (state.unsavedTabIds.includes(action.id)) {
        useTabStore.setState({ pendingCloseTabId: action.id, activeTabId: action.id });
        return;
      }
      state.forceCloseTab(action.id);
      return;
    }
    case "all": {
      for (const tab of [...state.tabs]) runClose({ kind: "tab", id: tab.id });
      return;
    }
    default: {
      const targets = closeTargets(state, action);
      if (targets.length === 0) return;
      useTabStore.setState(bulkCloseTabs(state, targets, action.id));
    }
  }
}

/**
 * 批量关闭「其它 / 左侧 / 右侧」的共同实现。有未保存改动的 tab 一律留下：
 * 「关闭前必须确认」对批量入口同样成立，否则关一次右侧就把编辑器里没写回的改动
 * 连同确认一起吞掉。留下的第一个直接进入待确认关闭，由承载它的界面接管保存 / 不保存 / 取消；
 * 真正关掉的那些才在这里丢掉未保存标记与待确认记录，不留下指向已消失 tab 的引用。
 */
function bulkCloseTabs(state: TabStoreState, candidates: Tab[], fallbackActiveId: string) {
  const unsaved = new Set(state.unsavedTabIds);
  const closing = candidates.filter((tab) => !unsaved.has(tab.id));
  const kept = candidates.filter((tab) => unsaved.has(tab.id));
  for (const tab of closing) {
    for (const hook of closeHooks) hook(tab);
  }
  const closedIds = new Set(closing.map((tab) => tab.id));
  const tabs = state.tabs.filter((tab) => !closedIds.has(tab.id));
  const activeStillOpen = tabs.some((tab) => tab.id === state.activeTabId);
  return {
    tabs,
    activeTabId: kept.length ? kept[0].id : activeStillOpen ? state.activeTabId : fallbackActiveId,
    unsavedTabIds: state.unsavedTabIds.filter((id) => !closedIds.has(id)),
    pendingCloseTabId: kept.length
      ? kept[0].id
      : state.pendingCloseTabId && closedIds.has(state.pendingCloseTabId)
        ? null
        : state.pendingCloseTabId,
  };
}

// === Tab openers ===

/**
 * 内置页面(设置 / 转发 / 密钥 / 审计 / 片段)各只有一个 tab,id 就是页面 id;已开着时 openTab 的
 * 同 id 去重直接聚焦。标签文字由 resolveTabLabel 按页面翻译,label 只是占位。
 */
export function openPageTab(pageId: string) {
  useTabStore.getState().openTab({ id: pageId, type: "page", label: pageId, meta: { type: "page", pageId } });
}

/**
 * 设置页只有一个 tab；重复调用由 openTab 的同 id 去重直接聚焦。
 * 给了 item 时落到该设置项，否则保持上次停留的项。
 */
export function openSettingsTab(label: string, item?: SettingsTab) {
  if (item) useSettingsUiStore.getState().setActiveTab(item);
  useTabStore.getState().openTab({ id: "settings", type: "page", label, meta: { type: "page", pageId: "settings" } });
}

/**
 * 编辑器 tab 的身份是「资产 + 远程路径」，不是会话 id ——
 * 冲突后重新读取会重建会话，tab 必须跟着换绑而不是被当成另一个 tab。
 */
export function findEditorTabId(tabs: Tab[], assetId: number, remotePath: string): string | null {
  const existing = tabs.find(
    (tab) => tab.meta.type === "editor" && tab.meta.assetId === assetId && tab.meta.remotePath === remotePath
  );
  return existing ? existing.id : null;
}

/**
 * 打开（或聚焦）内置编辑器承载的远程文件 tab。
 * 同一资产的同一路径已经有 tab 时直接聚焦，`createSession` 不会被调用 ——
 * 「不重复建立会话」这一点由这里保证，调用方只负责真正需要新会话时怎么建。
 */
export async function openRemoteFileEditorTab(params: {
  assetId: number;
  remotePath: string;
  createSession: () => Promise<{ sessionId: string; assetName: string }>;
}): Promise<string> {
  const { assetId, remotePath, createSession } = params;
  const store = useTabStore.getState();
  const existingId = findEditorTabId(store.tabs, assetId, remotePath);
  if (existingId) {
    store.activateTab(existingId);
    return existingId;
  }

  const { sessionId, assetName } = await createSession();
  const id = `editor-${sessionId}`;
  // 标题取远程路径的文件名；remotePath 是后端返回的绝对路径，无需再做规范化。
  const label = remotePath.split("/").filter(Boolean).at(-1) ?? remotePath;
  useTabStore.getState().openTab({
    id,
    type: "editor",
    label,
    meta: { type: "editor", sessionId, assetId, assetName, remotePath },
  });
  return id;
}

// === Persistence ===

const STORAGE_KEY = "tab_store";
const STARTUP_TAB_KEY = "startup_tab";

export interface SavedTabStore {
  tabs: Tab[];
  activeTabId: string | null;
}

export function applyStartupPreference(data: SavedTabStore): SavedTabStore {
  if (localStorage.getItem(STARTUP_TAB_KEY) === "home") {
    return { tabs: [], activeTabId: null };
  }
  return data;
}

let _persistReady = false;

useTabStore.subscribe((state, prevState) => {
  if (!_persistReady) return;
  if (state.tabs !== prevState.tabs || state.activeTabId !== prevState.activeTabId) {
    const data: SavedTabStore = { tabs: state.tabs, activeTabId: state.activeTabId };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  }
});

// Migration from old localStorage keys
function _migrateOldKeys(): SavedTabStore | null {
  const hasOldKeys =
    localStorage.getItem("open_page_tabs") !== null ||
    localStorage.getItem("terminal_open_tabs") !== null ||
    localStorage.getItem("ai_open_tabs") !== null ||
    localStorage.getItem("query_open_tabs") !== null;

  if (!hasOldKeys) return null;

  const tabs: Tab[] = [];

  // Migrate terminal tabs
  try {
    const raw = localStorage.getItem("terminal_open_tabs");
    if (raw) {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) {
        saved.forEach(
          (
            st: { assetId: number; assetName: string; assetIcon: string; host: string; port: number; username: string },
            i: number
          ) => {
            tabs.push({
              id: `restored-${st.assetId}-${i}`,
              type: "terminal",
              label: st.assetName,
              icon: st.assetIcon || undefined,
              meta: {
                type: "terminal",
                assetId: st.assetId,
                assetName: st.assetName,
                assetIcon: st.assetIcon,
                host: st.host,
                port: st.port,
                username: st.username,
              },
            });
          }
        );
      }
    }
  } catch {
    /* ignore */
  }

  // Migrate info tabs
  try {
    const raw = localStorage.getItem("terminal_info_tabs");
    if (raw) {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) {
        saved.forEach((it: { id: string; type: "asset" | "group"; targetId: number; name: string; icon?: string }) => {
          tabs.push({
            id: it.id,
            type: "info",
            label: it.name,
            icon: it.icon,
            meta: { type: "info", targetType: it.type, targetId: it.targetId, name: it.name, icon: it.icon },
          });
        });
      }
    }
  } catch {
    /* ignore */
  }

  // Migrate AI tabs (just conversation IDs — aiStore will load messages)
  try {
    const raw = localStorage.getItem("ai_open_tabs");
    if (raw) {
      const convIds = JSON.parse(raw);
      if (Array.isArray(convIds)) {
        convIds.forEach((convId: number) => {
          tabs.push({
            id: `ai-${convId}`,
            type: "ai",
            label: `Conversation ${convId}`,
            meta: { type: "ai", conversationId: convId, title: `Conversation ${convId}` },
          });
        });
      }
    }
  } catch {
    /* ignore */
  }

  // Migrate query tabs
  try {
    const raw = localStorage.getItem("query_open_tabs");
    if (raw) {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) {
        saved.forEach(
          (st: {
            assetId: number;
            assetName: string;
            assetIcon: string;
            assetType: "database" | "redis" | "mongodb" | "kafka" | "k8s" | "etcd";
            driver?: string;
            defaultDatabase?: string;
          }) => {
            tabs.push({
              id: `query-${st.assetId}`,
              type: "query",
              label: st.assetName,
              icon: st.assetIcon || undefined,
              meta: {
                type: "query",
                assetId: st.assetId,
                assetName: st.assetName,
                assetIcon: st.assetIcon,
                assetType: st.assetType,
                driver: st.driver,
                defaultDatabase: st.defaultDatabase,
              },
            });
          }
        );
      }
    }
  } catch {
    /* ignore */
  }

  // Migrate page tabs
  try {
    const raw = localStorage.getItem("open_page_tabs");
    if (raw) {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) {
        saved.forEach((pageId: string) => {
          tabs.push({
            id: pageId,
            type: "page",
            label: pageId,
            meta: { type: "page", pageId },
          });
        });
      }
    }
  } catch {
    /* ignore */
  }

  // Determine active tab
  let activeTabId: string | null = null;
  const lastActive = localStorage.getItem("last_active_tab");
  if (lastActive) {
    if (lastActive.startsWith("ai:")) {
      // old format: "ai:{tabId}" where tabId is like "ai-{convId}"
      const aiTabId = lastActive.slice(3);
      if (tabs.some((t) => t.id === aiTabId)) activeTabId = aiTabId;
    } else if (lastActive.startsWith("query:")) {
      const assetId = lastActive.slice(6);
      const qId = `query-${assetId}`;
      if (tabs.some((t) => t.id === qId)) activeTabId = qId;
    } else if (lastActive && !lastActive.startsWith("ai:") && !lastActive.startsWith("query:")) {
      // Page tab or empty
      if (tabs.some((t) => t.id === lastActive)) activeTabId = lastActive;
    }
  }
  // Check terminal active
  if (!activeTabId && (lastActive === "" || lastActive === null)) {
    try {
      const savedIdx = Number(localStorage.getItem("terminal_active_tab_idx"));
      const terminalTabs = tabs.filter((t) => t.type === "terminal");
      if (savedIdx >= 0 && savedIdx < terminalTabs.length) {
        activeTabId = terminalTabs[savedIdx].id;
      }
    } catch {
      /* ignore */
    }
  }
  // AI active
  if (!activeTabId) {
    try {
      const savedConv = Number(localStorage.getItem("ai_active_tab_conv"));
      if (savedConv) {
        const aiTab = tabs.find((t) => t.type === "ai" && (t.meta as AITabMeta).conversationId === savedConv);
        if (aiTab) activeTabId = aiTab.id;
      }
    } catch {
      /* ignore */
    }
  }

  // Clean up old keys
  const oldKeys = [
    "open_page_tabs",
    "last_active_tab",
    "terminal_open_tabs",
    "terminal_active_tab_idx",
    "terminal_info_tabs",
    "ai_open_tabs",
    "ai_active_tab_conv",
    "query_open_tabs",
    "tab_order",
  ];
  for (const key of oldKeys) localStorage.removeItem(key);

  return { tabs, activeTabId };
}

// Restore on startup
(function _restoreTabStore() {
  // Try new format first
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    try {
      const data: SavedTabStore = JSON.parse(raw);
      if (data.tabs && Array.isArray(data.tabs)) {
        const normalized = { tabs: data.tabs, activeTabId: data.activeTabId };
        const restored = applyStartupPreference(normalized);
        useTabStore.setState({ ...restored, restoredTabIds: restored.tabs.map((tab) => tab.id) });
        if (restored !== normalized) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(restored));
        }
        _persistReady = true;
        _fireRestoreHooks();
        return;
      }
    } catch {
      /* ignore */
    }
  }

  // Try migration from old format
  const migrated = _migrateOldKeys();
  if (migrated) {
    const restored = applyStartupPreference(migrated);
    useTabStore.setState({ ...restored, restoredTabIds: restored.tabs.map((tab) => tab.id) });
    // Save in new format immediately
    localStorage.setItem(STORAGE_KEY, JSON.stringify(restored));
  }

  _persistReady = true;
  _fireRestoreHooks();
})();
