import { useCallback, useEffect } from "react";
import { create } from "zustand";
import { toast } from "sonner";
import i18n from "@/i18n";
import { openSettingsTab } from "@/stores/tabStore";
import { GetAutoBackupSettings, GetAutoBackupStatus } from "../../../wailsjs/go/system/System";
import { EventsOn } from "../../../wailsjs/runtime/runtime";
import type { system } from "../../../wailsjs/go/models";
import { errorMessage } from "@/lib/errorMessage";

const AUTO_BACKUP_STATUS_EVENT = "autobackup:status";

interface AutoBackupHealthState {
  initialized: boolean;
  hasError: boolean;
  failedTargets: string[];
  lastCheckErrorCode: string;
  apply: (settings: system.AutoBackupSettings, status: system.AutoBackupStatus) => boolean;
  reset: () => void;
}

function computeHealth(
  settings: system.AutoBackupSettings | null | undefined,
  status: system.AutoBackupStatus | null | undefined
): { hasError: boolean; failedTargets: string[]; lastCheckErrorCode: string } {
  if (!settings?.enabled || !status) {
    return { hasError: false, failedTargets: [], lastCheckErrorCode: "" };
  }
  const enabledTargets = new Set(settings.targets ?? []);
  const failedTargets = (status.targets ?? [])
    .filter((t) => enabledTargets.has(t.id) && Boolean(t.errorCode))
    .map((t) => t.id);
  const lastCheckErrorCode = status.lastCheckResult === "failed" ? (status.lastCheckErrorCode ?? "") : "";
  const hasError = failedTargets.length > 0 || Boolean(lastCheckErrorCode);
  return { hasError, failedTargets, lastCheckErrorCode };
}

/**
 * 自动备份健康状态全局 store。
 * 供 Sidebar 设置图标与 SettingsPage 左侧导航渲染语义告警红点；
 * 状态从健康首次转为异常时弹出单次 toast.warning，避免轮询刷屏。
 */
export const useAutoBackupHealth = create<AutoBackupHealthState>((set, get) => ({
  initialized: false,
  hasError: false,
  failedTargets: [],
  lastCheckErrorCode: "",
  apply: (settings, status) => {
    const prev = get();
    const next = computeHealth(settings, status);
    const becameUnhealthy = prev.initialized && !prev.hasError && next.hasError;
    set({
      initialized: true,
      hasError: next.hasError,
      failedTargets: next.failedTargets,
      lastCheckErrorCode: next.lastCheckErrorCode,
    });
    return becameUnhealthy;
  },
  reset: () => set({ initialized: false, hasError: false, failedTargets: [], lastCheckErrorCode: "" }),
}));

/** 读取当前自动备份配置与状态，同步全局健康态并在首次转异常时提示。 */
export async function syncAutoBackupHealth(): Promise<void> {
  const [settings, status] = await Promise.all([GetAutoBackupSettings(), GetAutoBackupStatus()]);
  const becameUnhealthy = useAutoBackupHealth.getState().apply(settings, status);
  if (becameUnhealthy) {
    toast.warning(i18n.t("autoBackup.healthWarning"), {
      action: {
        label: i18n.t("autoBackup.healthViewAction"),
        onClick: () => openSettingsTab(i18n.t("nav.settings"), "backup"),
      },
    });
  }
}

/**
 * 订阅 `autobackup:status` 并在挂载时同步一次。
 * 使用单个 listener 取消句柄（不调用 EventsOff），避免移除 AutoBackupCard 等其它订阅者。
 */
export function useAutoBackupHealthSync(): void {
  const sync = useCallback(() => {
    syncAutoBackupHealth().catch((e: unknown) => {
      toast.error(`${i18n.t("autoBackup.healthSyncFailed")}: ${errorMessage(e)}`);
    });
  }, []);

  useEffect(() => {
    sync();
    const cancel = EventsOn(AUTO_BACKUP_STATUS_EVENT, sync);
    return () => {
      cancel?.();
    };
  }, [sync]);
}
