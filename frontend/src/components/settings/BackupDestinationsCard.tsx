import { useState } from "react";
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
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, ConfirmDialog } from "@opskat/ui";
import type { AsyncStatus } from "@/components/common/AsyncState";
import type { WebDAVAuthType } from "@/components/settings/WebDAVConfigDialog";

interface BackupDestinationsCardProps {
  localDir: string;
  localDirUpdating: boolean;
  onPickLocalDir: () => void;
  onOpenLocalDir: () => void;

  webdavLoad: { status: AsyncStatus; error: string | null };
  webdavConfigured: boolean;
  webdavURL: string;
  webdavAuthType: WebDAVAuthType;
  autoBackupUsesWebDAV: boolean;
  onRetryWebDAVConfig: () => void;
  onConfigureWebDAV: () => void;
  onClearWebDAV: () => Promise<void> | void;

  ghToken: string;
  ghUser: string;
  ghLoggingIn: boolean;
  autoBackupUsesGist: boolean;
  onGitHubLogin: () => void;
  onGitHubLogout: () => Promise<void> | void;
}

export function BackupDestinationsCard({
  localDir,
  localDirUpdating,
  onPickLocalDir,
  onOpenLocalDir,
  webdavLoad,
  webdavConfigured,
  webdavURL,
  webdavAuthType,
  autoBackupUsesWebDAV,
  onRetryWebDAVConfig,
  onConfigureWebDAV,
  onClearWebDAV,
  ghToken,
  ghUser,
  ghLoggingIn,
  autoBackupUsesGist,
  onGitHubLogin,
  onGitHubLogout,
}: BackupDestinationsCardProps) {
  const { t } = useTranslation();
  const [confirmClearWebDAV, setConfirmClearWebDAV] = useState(false);
  const [confirmLogoutGitHub, setConfirmLogoutGitHub] = useState(false);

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
                  {localDir ? (
                    <span className="font-mono" title={localDir}>
                      {localDir}
                    </span>
                  ) : (
                    t("backup.dest.notConfigured")
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {localDir && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={onOpenLocalDir}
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
                  disabled={localDirUpdating}
                  onClick={onPickLocalDir}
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
                  {webdavLoad.status === "loading" ? (
                    <span className="inline-flex items-center gap-1">
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                      {t("asyncState.loading")}
                    </span>
                  ) : webdavLoad.status === "error" ? (
                    <span className="inline-flex items-center gap-1 text-destructive" role="alert">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span className="truncate font-mono" title={webdavLoad.error ?? ""}>
                        {webdavLoad.error}
                      </span>
                    </span>
                  ) : webdavConfigured ? (
                    <span className="font-mono" title={webdavURL}>
                      {webdavURL}
                    </span>
                  ) : (
                    t("backup.dest.notConfigured")
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {webdavLoad.status === "error" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onRetryWebDAVConfig}
                    className="gap-1.5"
                    data-testid="dest-webdav-retry"
                  >
                    <RotateCw className="h-3.5 w-3.5" aria-hidden />
                    {t("action.retry")}
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={webdavLoad.status === "loading"}
                      onClick={onConfigureWebDAV}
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
                  {ghToken ? t("backup.gistLoggedIn", { user: ghUser }) : t("backup.dest.notSignedIn")}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {ghToken ? (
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
                    disabled={ghLoggingIn}
                    onClick={onGitHubLogin}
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
          void onClearWebDAV();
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
          void onGitHubLogout();
        }}
      />
    </>
  );
}
