import { create } from "zustand";
import { toast } from "sonner";
import i18n from "@/i18n";
import type { AsyncStatus } from "@/components/common/AsyncState";
import { openSettingsTab } from "@/stores/tabStore";
import { errorMessage } from "@/lib/errorMessage";
import {
  GetAutoBackupSettings,
  GetAutoBackupStatus,
  ListLocalAutoBackups,
  RunAutoBackupNow,
  SaveAutoBackupSettings,
  SelectAutoBackupDirectory,
} from "../../wailsjs/go/system/System";
import { system } from "../../wailsjs/go/models";
import { EventsOn } from "../../wailsjs/runtime/runtime";

/** 后端自动备份状态变了（无负载）：保存设置、一轮检查、WebDAV / GitHub 配置变化后都会发。 */
const AUTO_BACKUP_STATUS_EVENT = "autobackup:status";

export interface LoadState {
  status: AsyncStatus;
  error: string | null;
}

interface AutoBackupState {
  /** 已保存的设置；只由本 store 的 save / pickLocalDir 写入后端。 */
  settings: system.AutoBackupSettings | null;
  status: system.AutoBackupStatus | null;
  /** 设置与状态的读取状态。 */
  loadState: LoadState;
  /** 最近一次读到状态的时间（ms），相对时间显示以它为基准。 */
  statusAt: number;
  pickingLocalDir: boolean;
  runningNow: boolean;
  /** 本地自动备份文件夹里的快照。 */
  localBackups: system.LocalAutoBackupInfo[];
  localBackupsLoad: LoadState;

  /** 读取设置与状态，失败记在 loadState（首次读取与重试用）。 */
  load: () => Promise<void>;
  /** 静默重新读取设置与状态，失败抛出。 */
  refresh: () => Promise<void>;
  /** 保存整份设置（自动备份卡片的表单），成功后返回重新读到的设置。 */
  save: (input: system.AutoBackupSaveInput) => Promise<system.AutoBackupSettings>;
  /** 选择本地自动备份文件夹并只改文件夹保存；用户取消返回 null。 */
  pickLocalDir: () => Promise<string | null>;
  runNow: () => Promise<void>;
  refreshLocalBackups: (opts?: { silent?: boolean }) => Promise<void>;
}

/** 已启用且有选中位置报错，或最近一次检查失败，即视为异常。 */
function computeHasError(settings: system.AutoBackupSettings, status: system.AutoBackupStatus): boolean {
  if (!settings.enabled) return false;
  const enabledTargets = new Set(settings.targets);
  const targetFailed = status.targets.some((t) => enabledTargets.has(t.id) && Boolean(t.errorCode));
  return targetFailed || (status.lastCheckResult === "failed" && Boolean(status.lastCheckErrorCode));
}

function sameSettings(a: system.AutoBackupSettings, b: system.AutoBackupSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.passwordSet === b.passwordSet &&
    a.intervalMinutes === b.intervalMinutes &&
    a.keep === b.keep &&
    a.localDir === b.localDir &&
    a.targets.join(",") === b.targets.join(",")
  );
}

function warnUnhealthy() {
  toast.warning(i18n.t("autoBackup.healthWarning"), {
    action: {
      label: i18n.t("autoBackup.healthViewAction"),
      onClick: () => openSettingsTab(i18n.t("nav.settings"), "backup"),
    },
  });
}

// 设置的写入串行执行：后一次写入基于前一次写完后重新读到的设置，不会拿旧值覆盖刚保存的改动。
let writeChain: Promise<unknown> = Promise.resolve();
function enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
  const run = writeChain.then(write, write);
  // 链只负责排队；失败已经通过 run 交给调用方，不能让它卡住后面的写入。
  writeChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export const useAutoBackupStore = create<AutoBackupState>((set, get) => {
  /** 写入新读到的设置与状态；内容没变的设置保留原引用，表单不会因此重新合并。状态首次由健康转异常时提示一次。 */
  function commit(read: system.AutoBackupSettings, status: system.AutoBackupStatus): system.AutoBackupSettings {
    const prev = get();
    const wasHealthy = prev.settings !== null && prev.status !== null && !computeHasError(prev.settings, prev.status);
    const settings = prev.settings && sameSettings(prev.settings, read) ? prev.settings : read;
    set({ settings, status, statusAt: Date.now(), loadState: { status: "ready", error: null } });
    if (wasHealthy && computeHasError(settings, status)) warnUnhealthy();
    return settings;
  }

  async function readBack(): Promise<system.AutoBackupSettings> {
    const [settings, status] = await Promise.all([GetAutoBackupSettings(), GetAutoBackupStatus()]);
    return commit(settings, status);
  }

  return {
    settings: null,
    status: null,
    loadState: { status: "loading", error: null },
    statusAt: 0,
    pickingLocalDir: false,
    runningNow: false,
    localBackups: [],
    localBackupsLoad: { status: "loading", error: null },

    load: async () => {
      if (get().loadState.status !== "ready") set({ loadState: { status: "loading", error: null } });
      try {
        await readBack();
      } catch (e: unknown) {
        set({ loadState: { status: "error", error: errorMessage(e) } });
      }
    },

    refresh: async () => {
      await readBack();
    },

    save: (input) =>
      enqueueWrite(async () => {
        await SaveAutoBackupSettings(input);
        return readBack();
      }),

    pickLocalDir: async () => {
      if (get().pickingLocalDir) return null;
      set({ pickingLocalDir: true });
      try {
        const dir = await SelectAutoBackupDirectory();
        if (!dir) return null;
        await enqueueWrite(async () => {
          const current = get().settings;
          if (!current) throw new Error("auto backup settings are not loaded");
          // 只改文件夹：其余字段取已保存的值，自动备份卡片里没保存的编辑不会被这里顺带写进去。
          await SaveAutoBackupSettings(
            new system.AutoBackupSaveInput({
              enabled: current.enabled,
              password: "",
              intervalMinutes: current.intervalMinutes,
              keep: current.keep,
              targets: current.targets,
              localDir: dir,
            })
          );
          return readBack();
        });
        return dir;
      } finally {
        set({ pickingLocalDir: false });
      }
    },

    runNow: async () => {
      set({ runningNow: true });
      try {
        await RunAutoBackupNow();
      } finally {
        set({ runningNow: false });
      }
      await readBack();
    },

    refreshLocalBackups: async ({ silent = false } = {}) => {
      if (!silent) set({ localBackupsLoad: { status: "loading", error: null } });
      try {
        const list = await ListLocalAutoBackups();
        set({ localBackups: list ?? [], localBackupsLoad: { status: "ready", error: null } });
      } catch (e: unknown) {
        set({ localBackups: [], localBackupsLoad: { status: "error", error: errorMessage(e) } });
      }
    },
  };
});

/** 自动备份是否异常：侧栏设置图标与设置页导航的告警红点。 */
export function selectAutoBackupHasError(s: AutoBackupState): boolean {
  return s.settings !== null && s.status !== null && computeHasError(s.settings, s.status);
}

/** 自动备份是否启用并选中了该位置（清除 WebDAV / 退出 GitHub 前提示影响）。 */
export function selectAutoBackupUsesTarget(id: string) {
  return (s: AutoBackupState): boolean => Boolean(s.settings?.enabled && s.settings.targets.includes(id));
}

/**
 * App 挂载时调用：读取一次并订阅 `autobackup:status`（全应用唯一的订阅），返回取消函数。
 * 读取失败 toast：设置页之外看不到 loadState，健康红点不能静默停在旧状态。
 */
export function startAutoBackupSync(): () => void {
  const { load, refresh } = useAutoBackupStore.getState();
  const reportFailure = (message: string) => toast.error(`${i18n.t("autoBackup.healthSyncFailed")}: ${message}`);
  void load().then(() => {
    const { loadState } = useAutoBackupStore.getState();
    if (loadState.status === "error") reportFailure(loadState.error ?? "");
  });
  return EventsOn(AUTO_BACKUP_STATUS_EVENT, () => {
    refresh().catch((e: unknown) => reportFailure(errorMessage(e)));
  });
}
