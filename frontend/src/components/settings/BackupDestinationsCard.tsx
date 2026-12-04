import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  Cloud,
  ExternalLink,
  FolderOpen,
  Github,
  HardDrive,
  Loader2,
  LogOut,
  RotateCw,
  Settings2,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, ConfirmDialog } from "@opskat/ui";
import { selectAutoBackupUsesTarget, useAutoBackupStore, type LoadState } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { useGitHubSignIn, usePickLocalBackupDir } from "@/components/settings/useBackupActions";
import { notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";
import { OpenDirectory } from "../../../wailsjs/go/system/System";

/** 行内的读取状态：读取中转圈，读取失败显示原因；读取成功才渲染 children（避免失败被当成「未配置」）。 */
function RowLoadState({ load, children }: { load: LoadState; children: ReactNode }) {
  const { t } = useTranslation();
  if (load.status === "loading") {
    return (
      <span className="inline-flex items-center gap-1">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
        {t("asyncState.loading")}
      </span>
    );
  }
  if (load.status === "error") {
    return (
      <span className="inline-flex items-center gap-1 text-destructive" role="alert">
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="truncate font-mono" title={load.error ?? ""}>
          {load.error}
        </span>
      </span>
    );
  }
  return <>{children}</>;
}

function RowRetryButton({ onClick, testId }: { onClick: () => void; testId: string }) {
  const { t } = useTranslation();
  return (
    <Button type="button" variant="outline" size="sm" onClick={onClick} className="gap-1.5" data-testid={testId}>
      <RotateCw className="h-3.5 w-3.5" aria-hidden />
      {t("action.retry")}
    </Button>
  );
}

export function BackupDestinationsCard() {
  const { t } = useTranslation();
  const [confirmClearWebDAV, setConfirmClearWebDAV] = useState(false);
  const [confirmLogoutGitHub, setConfirmLogoutGitHub] = useState(false);

  const localDirLoad = useAutoBackupStore((s) => s.loadState);
  const localDir = useAutoBackupStore((s) => s.settings?.localDir ?? "");
  const localDirUpdating = useAutoBackupStore((s) => s.pickingLocalDir);
  const retryLocalDir = useAutoBackupStore((s) => s.load);
  const autoBackupUsesWebDAV = useAutoBackupStore(selectAutoBackupUsesTarget("webdav"));
  const autoBackupUsesGist = useAutoBackupStore(selectAutoBackupUsesTarget("gist"));
  const pickLocalDir = usePickLocalBackupDir();

  const webdavLoad = useBackupDestinationsStore((s) => s.webdavConfigLoad);
  const webdavConfigured = useBackupDestinationsStore((s) => s.webdavConfigured);
  const webdavURL = useBackupDestinationsStore((s) => s.webdavForm.url);
  const webdavAuthType = useBackupDestinationsStore((s) => s.webdavForm.authType);
  const retryWebDAVConfig = useBackupDestinationsStore((s) => s.loadWebDAVConfig);
  const setWebDAVDialogOpen = useBackupDestinationsStore((s) => s.setWebDAVDialogOpen);
  const clearWebDAV = useBackupDestinationsStore((s) => s.clearWebDAV);

  const githubLoad = useBackupDestinationsStore((s) => s.githubLoad);
  const ghToken = useBackupDestinationsStore((s) => s.githubToken);
  const ghUser = useBackupDestinationsStore((s) => s.githubUser);
  const ghLoggingIn = useBackupDestinationsStore((s) => s.githubSigningIn);
  const retryGitHub = useBackupDestinationsStore((s) => s.loadGitHub);
  const signOutGitHub = useBackupDestinationsStore((s) => s.signOutGitHub);
  const signInGitHub = useGitHubSignIn();

  const openLocalDir = () => {
    OpenDirectory(localDir).catch((e: unknown) => toast.error(errorMessage(e)));
  };

  const handleClearWebDAV = () => {
    clearWebDAV()
      .then(() => notifySuccess(t("backup.webdavCleared")))
      .catch((e: unknown) => toast.error(errorMessage(e)));
  };

  const handleSignOutGitHub = () => {
    signOutGitHub().catch((e: unknown) => toast.error(errorMessage(e)));
  };

  const handleRetryGitHub = () => {
    retryGitHub()
      .then(({ tokenExpired }) => {
        if (tokenExpired) toast.warning(t("backup.gistTokenExpired"));
      })
      .catch((e: unknown) => toast.error(errorMessage(e)));
  };

  const authLabel =
    webdavAuthType === "basic"
      ? t("backup.webdavAuthBasic")
      : webdavAuthType === "bearer"
        ? t("backup.webdavAuthBearer")
        : t("backup.webdavAuthNone");

  return (
    <>
      <Card data-testid="backup-destinations-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <HardDrive className="h-4 w-4" aria-hidden />
            {t("backup.dest.title")}
          </CardTitle>
          <CardDescription>{t("backup.dest.desc")}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="divide-y divide-border rounded-lg border border-border">
            {/* Row 1: Local auto-backup folder */}
            <div className="flex items-center gap-3 px-3.5 py-2.5" data-testid="dest-row-local">
              <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">{t("backup.dest.localTitle")}</div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">
                  <RowLoadState load={localDirLoad}>
                    {localDir ? (
                      <span className="font-mono" title={localDir}>
                        {localDir}
                      </span>
                    ) : (
                      t("backup.dest.notConfigured")
                    )}
                  </RowLoadState>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {localDirLoad.status === "error" ? (
                  <RowRetryButton onClick={() => void retryLocalDir()} testId="dest-local-retry" />
                ) : (
                  <>
                    {localDir && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={openLocalDir}
                        aria-label={t("backup.dest.openFolder")}
                        title={t("backup.dest.openFolder")}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={localDirUpdating || localDirLoad.status === "loading"}
                      onClick={pickLocalDir}
                      className="gap-1.5"
                      data-testid="dest-local-pick"
                    >
                      {localDirUpdating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      ) : (
                        <FolderOpen className="h-3.5 w-3.5" aria-hidden />
                      )}
                      {localDir ? t("backup.dest.changeFolder") : t("backup.dest.chooseFolder")}
                    </Button>
                  </>
                )}
              </div>
            </div>

            {/* Row 2: WebDAV */}
            <div className="flex items-center gap-3 px-3.5 py-2.5" data-testid="dest-row-webdav">
              <Cloud className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground">{t("backup.webdav")}</span>
                  {webdavLoad.status === "ready" && webdavConfigured && (
                    <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {authLabel}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">
                  <RowLoadState load={webdavLoad}>
                    {webdavConfigured ? (
                      <span className="font-mono" title={webdavURL}>
                        {webdavURL}
                      </span>
                    ) : (
                      t("backup.dest.notConfigured")
                    )}
                  </RowLoadState>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {webdavLoad.status === "error" ? (
                  <RowRetryButton onClick={() => void retryWebDAVConfig()} testId="dest-webdav-retry" />
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={webdavLoad.status === "loading"}
                      onClick={() => setWebDAVDialogOpen(true)}
                      className="gap-1.5"
                      data-testid="dest-webdav-configure"
                    >
                      <Settings2 className="h-3.5 w-3.5" aria-hidden />
                      {t("backup.dest.configure")}
                    </Button>
                    {webdavConfigured && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmClearWebDAV(true)}
                        className="gap-1 text-muted-foreground hover:text-destructive"
                        data-testid="dest-webdav-clear"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        {t("backup.webdavClear")}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Row 3: GitHub Gist */}
            <div className="flex items-center gap-3 px-3.5 py-2.5" data-testid="dest-row-gist">
              <Github className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">{t("backup.gist")}</div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">
                  <RowLoadState load={githubLoad}>
                    {ghToken ? t("backup.gistLoggedIn", { user: ghUser }) : t("backup.dest.notSignedIn")}
                  </RowLoadState>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {githubLoad.status === "error" ? (
                  <RowRetryButton onClick={handleRetryGitHub} testId="dest-github-retry" />
                ) : ghToken ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmLogoutGitHub(true)}
                    className="gap-1.5 text-muted-foreground hover:text-destructive"
                    data-testid="dest-github-logout"
                  >
                    <LogOut className="h-3.5 w-3.5" aria-hidden />
                    {t("backup.gistLogout")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={ghLoggingIn || githubLoad.status === "loading"}
                    onClick={signInGitHub}
                    className="gap-1.5"
                    data-testid="dest-github-login"
                  >
                    {ghLoggingIn ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <Github className="h-3.5 w-3.5" aria-hidden />
                    )}
                    {ghLoggingIn ? t("backup.deviceFlowWaiting") : t("backup.gistLogin")}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmClearWebDAV}
        onOpenChange={setConfirmClearWebDAV}
        title={t("backup.dest.webdavClearConfirmTitle")}
        description={
          autoBackupUsesWebDAV ? t("backup.dest.webdavClearConfirmAutoImpact") : t("backup.dest.webdavClearConfirmDesc")
        }
        cancelText={t("action.cancel")}
        confirmText={t("backup.dest.webdavClearConfirmAction")}
        confirmTestId="dest-webdav-clear-confirm"
        onConfirm={() => {
          setConfirmClearWebDAV(false);
          handleClearWebDAV();
        }}
      />

      <ConfirmDialog
        open={confirmLogoutGitHub}
        onOpenChange={setConfirmLogoutGitHub}
        title={t("backup.dest.gistLogoutConfirmTitle")}
        description={
          autoBackupUsesGist ? t("backup.dest.gistLogoutConfirmAutoImpact") : t("backup.dest.gistLogoutConfirmDesc")
        }
        cancelText={t("action.cancel")}
        confirmText={t("backup.dest.gistLogoutConfirmAction")}
        confirmTestId="dest-github-logout-confirm"
        onConfirm={() => {
          setConfirmLogoutGitHub(false);
          handleSignOutGitHub();
        }}
      />
    </>
  );
}
