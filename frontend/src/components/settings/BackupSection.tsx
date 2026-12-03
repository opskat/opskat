import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AutoBackupCard } from "@/components/settings/AutoBackupCard";
import { BackupDestinationsCard } from "@/components/settings/BackupDestinationsCard";
import { BackupSnapshotsCard } from "@/components/settings/BackupSnapshotsCard";
import { GitHubDeviceFlowDialog } from "@/components/settings/GitHubDeviceFlowDialog";
import { WebDAVConfigDialog } from "@/components/settings/WebDAVConfigDialog";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { errorMessage } from "@/lib/errorMessage";

/** 备份设置页：存储位置、自动备份、手动备份与恢复三张卡片；数据都在 autoBackupStore / backupDestinationsStore。 */
export function BackupSection() {
  const { t } = useTranslation();
  const webdavDialogOpen = useBackupDestinationsStore((s) => s.webdavDialogOpen);
  const setWebDAVDialogOpen = useBackupDestinationsStore((s) => s.setWebDAVDialogOpen);
  const webdavForm = useBackupDestinationsStore((s) => s.webdavForm);
  const loadWebDAVConfig = useBackupDestinationsStore((s) => s.loadWebDAVConfig);

  // 打开备份页时重新读取自动备份设置与存储位置（WebDAV 配置、GitHub 登录），各自的快照列表随之加载。
  useEffect(() => {
    void useAutoBackupStore.getState().load();
    const destinations = useBackupDestinationsStore.getState();
    void destinations.loadWebDAVConfig();
    destinations
      .loadGitHub()
      .then(({ tokenExpired }) => {
        if (tokenExpired) toast.warning(t("backup.gistTokenExpired"));
      })
      .catch((e: unknown) => toast.error(errorMessage(e)));
  }, [t]);

  return (
    <>
      <BackupDestinationsCard />
      <AutoBackupCard />
      <BackupSnapshotsCard />

      <WebDAVConfigDialog
        open={webdavDialogOpen}
        onOpenChange={setWebDAVDialogOpen}
        initial={webdavForm}
        onSaved={loadWebDAVConfig}
      />
      <GitHubDeviceFlowDialog />
    </>
  );
}
