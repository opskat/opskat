import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Archive, Cloud, Download, ExternalLink, FolderOpen, Github, RefreshCw, Upload } from "lucide-react";
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Separator, cn } from "@opskat/ui";
import { AsyncState, type AsyncStatus } from "@/components/common/AsyncState";
import { Segmented, type SegmentedOption } from "@/components/asset/fields";
import { backup_svc, system } from "../../../wailsjs/go/models";
import { BrowserOpenURL } from "../../../wailsjs/runtime/runtime";
import { formatLocalDateTime } from "@/lib/formatDateTime";
import { formatBytes } from "@/lib/formatBytes";

export type SnapshotSourceTab = "webdav" | "gist" | "local";

type LoadState = { status: AsyncStatus; error: string | null };

interface BackupSnapshotsCardProps {
  activeTab: SnapshotSourceTab;
  onActiveTabChange: (tab: SnapshotSourceTab) => void;

  /** Loading the stored WebDAV config — until it succeeds, "not configured" is unknown. */
  webdavConfigLoad: LoadState;
  onRetryWebDAVConfig: () => void;
  webdavConfigured: boolean;
  webdavBackups: backup_svc.WebDAVBackupInfo[];
  webdavLoad: { status: AsyncStatus; error: string | null };
  onRefreshWebDAV: () => void;
  onBackupToWebDAV: () => void;
  onRestoreWebDAV: (backup: backup_svc.WebDAVBackupInfo) => void;
  onConfigureWebDAV: () => void;

  ghSignedIn: boolean;
  gists: backup_svc.GistInfo[];
  gistLoad: { status: AsyncStatus; error: string | null };
  onRefreshGists: () => void;
  onBackupToGist: () => void;
  onRestoreGist: (gist: backup_svc.GistInfo) => void;
  onSignInGitHub: () => void;

  /** Loading the auto-backup settings that hold the local folder — until it succeeds, "not configured" is unknown. */
  localDirLoad: LoadState;
  onRetryLocalDir: () => void;
  localDir: string;
  localBackups: system.LocalAutoBackupInfo[];
  localLoad: { status: AsyncStatus; error: string | null };
  onRefreshLocal: () => void;
  onRestoreLocalAuto: (backup: system.LocalAutoBackupInfo) => void;
  onPickLocalDir: () => void;

  onExportToFile: () => void;
  onRestoreFromFile: () => void;
}

function safeFormatDateTime(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatLocalDateTime(iso);
}

export function BackupSnapshotsCard({
  activeTab,
  onActiveTabChange,
  webdavConfigLoad,
  onRetryWebDAVConfig,
  webdavConfigured,
  webdavBackups,
  webdavLoad,
  onRefreshWebDAV,
  onBackupToWebDAV,
  onRestoreWebDAV,
  onConfigureWebDAV,
  ghSignedIn,
  gists,
  gistLoad,
  onRefreshGists,
  onBackupToGist,
  onRestoreGist,
  onSignInGitHub,
  localDirLoad,
  onRetryLocalDir,
  localDir,
  localBackups,
  localLoad,
  onRefreshLocal,
  onRestoreLocalAuto,
  onPickLocalDir,
  onExportToFile,
  onRestoreFromFile,
}: BackupSnapshotsCardProps) {
  const { t } = useTranslation();

  const tabOptions: SegmentedOption<SnapshotSourceTab>[] = useMemo(
    () => [
      { value: "webdav", label: t("backup.snapshotTabWebDAV"), icon: Cloud, testid: "snapshot-tab-webdav" },
      { value: "gist", label: t("backup.snapshotTabGist"), icon: Github, testid: "snapshot-tab-gist" },
      { value: "local", label: t("backup.snapshotTabLocal"), icon: FolderOpen, testid: "snapshot-tab-local" },
    ],
    [t]
  );

  const canRefreshActive =
    (activeTab === "webdav" && webdavConfigured) ||
    (activeTab === "gist" && ghSignedIn) ||
    (activeTab === "local" && Boolean(localDir));

  const isRefreshingActive =
    (activeTab === "webdav" && webdavConfigured && webdavLoad.status === "loading") ||
    (activeTab === "gist" && ghSignedIn && gistLoad.status === "loading") ||
    (activeTab === "local" && Boolean(localDir) && localLoad.status === "loading");

  const handleRefreshActive = () => {
    if (activeTab === "webdav") onRefreshWebDAV();
    else if (activeTab === "gist") onRefreshGists();
    else onRefreshLocal();
  };

  return (
    <Card data-testid="backup-snapshots-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Archive className="h-4 w-4" aria-hidden />
          {t("backup.manualTitle")}
        </CardTitle>
        <CardDescription>{t("backup.manualDesc")}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Manual backup & local file restore action bar */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onExportToFile}
            className="gap-1.5"
            data-testid="backup-export-file-btn"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden />
            {t("backup.exportToFile")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!webdavConfigured}
            onClick={onBackupToWebDAV}
            className="gap-1.5"
            data-testid="backup-push-webdav-btn"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden />
            {t("backup.backupToWebDAV")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!ghSignedIn}
            onClick={onBackupToGist}
            className="gap-1.5"
            data-testid="backup-push-gist-btn"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden />
            {t("backup.backupToGist")}
          </Button>
          <div className="ml-auto">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onRestoreFromFile}
              className="gap-1.5"
              data-testid="backup-restore-file-btn"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              {t("backup.restoreFromFile")}
            </Button>
          </div>
        </div>

        <Separator />

        {/* Unified snapshots viewer */}
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Segmented
              value={activeTab}
              onChange={onActiveTabChange}
              options={tabOptions}
              className="flex-1"
              aria-label={t("backup.snapshotsTitle")}
            />
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={!canRefreshActive || isRefreshingActive}
              onClick={handleRefreshActive}
              aria-label={t("backup.refreshSnapshots")}
              title={t("backup.refreshSnapshots")}
              data-testid="backup-snapshots-refresh"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", isRefreshingActive && "animate-spin")} aria-hidden />
            </Button>
          </div>

          {activeTab === "webdav" &&
            (webdavConfigLoad.status !== "ready" ? (
              <AsyncState
                status={webdavConfigLoad.status}
                error={webdavConfigLoad.error}
                onRetry={onRetryWebDAVConfig}
                className="rounded-lg border border-border py-8"
              />
            ) : !webdavConfigured ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center">
                <Cloud className="h-5 w-5 text-muted-foreground" aria-hidden />
                <p className="text-xs text-muted-foreground">{t("backup.unconfiguredWebDAV")}</p>
                <Button type="button" variant="outline" size="sm" onClick={onConfigureWebDAV}>
                  {t("backup.dest.configure")}
                </Button>
              </div>
            ) : (
              <AsyncState
                status={webdavLoad.status}
                error={webdavLoad.error}
                onRetry={onRefreshWebDAV}
                className="rounded-lg border border-border py-8"
                empty={
                  webdavBackups.length === 0 ? (
                    <div className="flex flex-col items-center gap-1.5">
                      <Cloud className="h-5 w-5 opacity-50" aria-hidden />
                      <p className="text-xs">{t("backup.emptyWebDAVSnapshots")}</p>
                    </div>
                  ) : undefined
                }
              >
                <div className="divide-y divide-border rounded-lg border border-border">
                  {webdavBackups.map((backup) => (
                    <div
                      key={backup.name}
                      data-testid={`webdav-snapshot-${backup.name}`}
                      className="flex items-center gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-mono text-xs font-medium text-foreground" title={backup.name}>
                            {backup.name}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-medium",
                              backup.auto ? "bg-info/15 text-info" : "bg-muted text-muted-foreground"
                            )}
                          >
                            {backup.auto ? t("backup.sourceAuto") : t("backup.sourceManual")}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <span>{safeFormatDateTime(backup.createdAt || backup.updatedAt)}</span>
                          <span aria-hidden>·</span>
                          <span>{formatBytes(backup.size)}</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onRestoreWebDAV(backup)}
                        className="shrink-0 gap-1.5"
                        data-testid={`webdav-restore-${backup.name}`}
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden />
                        {t("backup.restoreAction")}
                      </Button>
                    </div>
                  ))}
                </div>
              </AsyncState>
            ))}

          {activeTab === "gist" &&
            (!ghSignedIn ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center">
                <Github className="h-5 w-5 text-muted-foreground" aria-hidden />
                <p className="text-xs text-muted-foreground">{t("backup.unconfiguredGist")}</p>
                <Button type="button" variant="outline" size="sm" onClick={onSignInGitHub}>
                  {t("backup.gistLogin")}
                </Button>
              </div>
            ) : (
              <AsyncState
                status={gistLoad.status}
                error={gistLoad.error}
                onRetry={onRefreshGists}
                className="rounded-lg border border-border py-8"
                empty={
                  gists.length === 0 ? (
                    <div className="flex flex-col items-center gap-1.5">
                      <Github className="h-5 w-5 opacity-50" aria-hidden />
                      <p className="text-xs">{t("backup.emptyGistSnapshots")}</p>
                    </div>
                  ) : undefined
                }
              >
                <div className="divide-y divide-border rounded-lg border border-border">
                  {gists.map((gist) => {
                    const isAuto = (gist.description || "").startsWith("OpsKat Auto Backup");
                    return (
                      <div
                        key={gist.id}
                        data-testid={`gist-snapshot-${gist.id}`}
                        className="flex items-center gap-3 px-3.5 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span
                              className="truncate text-xs font-medium text-foreground"
                              title={gist.description || gist.id}
                            >
                              {gist.description || gist.id}
                            </span>
                            <span
                              className={cn(
                                "shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-medium",
                                isAuto ? "bg-info/15 text-info" : "bg-muted text-muted-foreground"
                              )}
                            >
                              {isAuto ? t("backup.sourceAuto") : t("backup.sourceManual")}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                            {safeFormatDateTime(gist.updatedAt)}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {gist.htmlUrl && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => BrowserOpenURL(gist.htmlUrl)}
                              aria-label={t("backup.gistViewRevisions")}
                              title={t("backup.gistViewRevisions")}
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => onRestoreGist(gist)}
                            className="gap-1.5"
                            data-testid={`gist-restore-${gist.id}`}
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden />
                            {t("backup.restoreAction")}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </AsyncState>
            ))}

          {activeTab === "local" &&
            (localDirLoad.status !== "ready" ? (
              <AsyncState
                status={localDirLoad.status}
                error={localDirLoad.error}
                onRetry={onRetryLocalDir}
                className="rounded-lg border border-border py-8"
              />
            ) : !localDir ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center">
                <FolderOpen className="h-5 w-5 text-muted-foreground" aria-hidden />
                <p className="text-xs text-muted-foreground">{t("backup.unconfiguredLocal")}</p>
                <Button type="button" variant="outline" size="sm" onClick={onPickLocalDir}>
                  {t("backup.dest.chooseFolder")}
                </Button>
              </div>
            ) : (
              <AsyncState
                status={localLoad.status}
                error={localLoad.error}
                onRetry={onRefreshLocal}
                className="rounded-lg border border-border py-8"
                empty={
                  localBackups.length === 0 ? (
                    <div className="flex flex-col items-center gap-1.5">
                      <FolderOpen className="h-5 w-5 opacity-50" aria-hidden />
                      <p className="text-xs">{t("backup.emptyLocalSnapshots")}</p>
                    </div>
                  ) : undefined
                }
              >
                <div className="divide-y divide-border rounded-lg border border-border">
                  {localBackups.map((backup) => (
                    <div
                      key={backup.path}
                      data-testid={`local-snapshot-${backup.name}`}
                      className="flex items-center gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-mono text-xs font-medium text-foreground" title={backup.name}>
                            {backup.name}
                          </span>
                          <span className="shrink-0 rounded-sm bg-info/15 px-1.5 py-0.5 text-[11px] font-medium text-info">
                            {t("backup.sourceAuto")}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          <span>{safeFormatDateTime(backup.updatedAt)}</span>
                          <span aria-hidden>·</span>
                          <span>{formatBytes(backup.size)}</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onRestoreLocalAuto(backup)}
                        className="shrink-0 gap-1.5"
                        data-testid={`local-restore-${backup.name}`}
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden />
                        {t("backup.restoreAction")}
                      </Button>
                    </div>
                  ))}
                </div>
              </AsyncState>
            ))}
        </div>
      </CardContent>
    </Card>
  );
}
