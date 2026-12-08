import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";

/** 登录 GitHub（存储位置、自动备份、快照列表多处入口共用），成功 / 失败各提示一次，用户取消不提示。 */
export function useGitHubSignIn(): () => void {
  const { t } = useTranslation();
  const signIn = useBackupDestinationsStore((s) => s.signInGitHub);
  return useCallback(() => {
    signIn()
      .then((login) => {
        if (login) notifySuccess(t("backup.gistLoggedIn", { user: login }));
      })
      .catch((e: unknown) => toast.error(errorMessage(e)));
  }, [signIn, t]);
}

/** 选择本地自动备份文件夹并保存（存储位置卡片与本地快照空态共用）。 */
export function usePickLocalBackupDir(): () => void {
  const { t } = useTranslation();
  const pickLocalDir = useAutoBackupStore((s) => s.pickLocalDir);
  return useCallback(() => {
    pickLocalDir()
      .then((dir) => {
        if (dir) notifySuccess(t("backup.dest.localFolderSaved"));
      })
      .catch((e: unknown) => toast.error(errorMessage(e)));
  }, [pickLocalDir, t]);
}
