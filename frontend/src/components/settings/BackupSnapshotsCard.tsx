import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Archive, Cloud, Download, ExternalLink, FolderOpen, Github, RefreshCw, Upload } from "lucide-react";
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Separator, cn } from "@opskat/ui";
import { AsyncState } from "@/components/common/AsyncState";
import { Segmented, type SegmentedOption } from "@/components/asset/fields";
import { ExportDialog } from "@/components/settings/ExportDialog";
import { BackupImportDialog, type BackupImportSource } from "@/components/settings/BackupImportDialog";
import { useGitHubSignIn, usePickLocalBackupDir } from "@/components/settings/useBackupActions";
import { useAutoBackupStore } from "@/stores/autoBackupStore";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { errorMessage } from "@/lib/errorMessage";
import {
  ExecuteImportFile,
  ImportFromGist,
  ImportFromWebDAV,
  PreviewGistBackup,
  PreviewImportFile,
  PreviewWebDAVBackup,
  SelectImportFile,
} from "../../../wailsjs/go/system/System";
import { backup_svc, system } from "../../../wailsjs/go/models";
import { BrowserOpenURL } from "../../../wailsjs/runtime/runtime";
import { formatLocalDateTime } from "@/lib/formatDateTime";
import { formatBytes } from "@/lib/formatBytes";

type SnapshotSourceTab = "webdav" | "gist" | "local";

function safeFormatDateTime(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatLocalDateTime(iso);
}

/** 手动备份与恢复：导出到文件 / WebDAV / Gist，三个来源的快照列表与恢复对话框。 */
export function BackupSnapshotsCard() {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<SnapshotSourceTab>("webdav");
  const [exportOpen, setExportOpen] = useState(false);
  const [exportMode, setExportMode] = useState<"file" | "gist" | "webdav">("file");
  // 恢复对话框（本地文件、WebDAV、Gist、本地自动备份共用）只在打开时挂载：关闭即丢弃来源与对话框里的密码 / 解密摘要。
  const [importSource, setImportSource] = useState<BackupImportSource | null>(null);
  const [importSeq, setImportSeq] = useState(0);

  const webdavConfigLoad = useBackupDestinationsStore((s) => s.webdavConfigLoad);
  const webdavConfigured = useBackupDestinationsStore((s) => s.webdavConfigured);
  const webdavBackups = useBackupDestinationsStore((s) => s.webdavBackups);
  const webdavLoad = useBackupDestinationsStore((s) => s.webdavBackupsLoad);
  const webdavExportDefaults = useBackupDestinationsStore((s) => s.webdavExportDefaults);
  const loadWebDAVConfig = useBackupDestinationsStore((s) => s.loadWebDAVConfig);
  const refreshWebDAV = useBackupDestinationsStore((s) => s.refreshWebDAVBackups);
  const exportToWebDAV = useBackupDestinationsStore((s) => s.exportToWebDAV);
  const setWebDAVDialogOpen = useBackupDestinationsStore((s) => s.setWebDAVDialogOpen);
  const ghToken = useBackupDestinationsStore((s) => s.githubToken);
  const gists = useBackupDestinationsStore((s) => s.gists);
  const gistLoad = useBackupDestinationsStore((s) => s.gistsLoad);
  const refreshGists = useBackupDestinationsStore((s) => s.refreshGists);
  const exportToGist = useBackupDestinationsStore((s) => s.exportToGist);
  const signInGitHub = useGitHubSignIn();
  const ghSignedIn = Boolean(ghToken);

  const localDirLoad = useAutoBackupStore((s) => s.loadState);
  const localDir = useAutoBackupStore((s) => s.settings?.localDir ?? "");
  const autoBackupStatus = useAutoBackupStore((s) => s.status);
  const localBackups = useAutoBackupStore((s) => s.localBackups);
  const localLoad = useAutoBackupStore((s) => s.localBackupsLoad);
  const retryLocalDir = useAutoBackupStore((s) => s.load);
  const refreshLocalBackups = useAutoBackupStore((s) => s.refreshLocalBackups);
  const pickLocalDir = usePickLocalBackupDir();

  // 本地快照：换了文件夹时带加载态重新列出；自动备份状态变化（可能刚写了新快照）时静默刷新。
  const listedDirRef = useRef("");
  useEffect(() => {
    if (!localDir) return;
    const sameDir = listedDirRef.current === localDir;
    listedDirRef.current = localDir;
    void refreshLocalBackups({ silent: sameDir });
  }, [localDir, autoBackupStatus, refreshLocalBackups]);

  const openExport = (mode: "file" | "gist" | "webdav") => {
    setExportMode(mode);
    setExportOpen(true);
  };

  const openImport = (source: BackupImportSource) => {
    setImportSource(source);
    setImportSeq((n) => n + 1);
  };

  const handleRestoreFromFile = async () => {
    try {
      const info = await SelectImportFile();
      if (!info || !info.filePath) return;
      const { filePath } = info;
      openImport({
        title: t("backup.importTitle"),
        passwordPrompt: t("backup.encryptedFile"),
        successMessage: t("backup.importSuccess"),
        encrypted: info.encrypted,
        initialSummary: info.summary ?? null,
        preview: (password) => PreviewImportFile(filePath, password),
        execute: (password, opts) => ExecuteImportFile(filePath, password, opts),
      });
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  };

  const handleRestoreWebDAV = (backup: backup_svc.WebDAVBackupInfo) => {
    const name = backup.name;
    openImport({
      title: t("backup.webdavPull"),
      passwordPrompt: t("backup.enterPassword"),
      successMessage: t("backup.webdavPullSuccess"),
      encrypted: true,
      initialSummary: null,
      preview: (password) => PreviewWebDAVBackup(name, password),
      execute: (password, opts) => ImportFromWebDAV(name, password, opts),
    });
  };

  const handleRestoreGist = (gist: backup_svc.GistInfo) => {
    const gistId = gist.id;
    const token = ghToken;
    openImport({
      title: t("backup.gistPull"),
      passwordPrompt: t("backup.enterPassword"),
      successMessage: t("backup.gistPullSuccess"),
      encrypted: true,
      initialSummary: null,
      preview: (password) => PreviewGistBackup(gistId, password, token),
      execute: (password, opts) => ImportFromGist(gistId, password, token, opts),
    });
  };

  const handleRestoreLocalAuto = (backup: system.LocalAutoBackupInfo) => {
    const filePath = backup.path;
    openImport({
      title: t("backup.restoreLocalAutoTitle"),
      passwordPrompt: t("backup.enterPassword"),
      successMessage: t("backup.importSuccess"),
      encrypted: true,
      initialSummary: null,
      preview: (password) => PreviewImportFile(filePath, password),
      execute: (password, opts) => ExecuteImportFile(filePath, password, opts),
    });
  };

  const handleWebDAVExport = async (password: string, opts: backup_svc.ExportOptions) => {
    if (!password) throw new Error(t("backup.passwordRequired"));
    await exportToWebDAV(password, opts);
  };

  const handleGistExport = async (password: string, gistId: string, opts: backup_svc.ExportOptions) => {
    if (!password) throw new Error(t("backup.passwordRequired"));
    await exportToGist(password, gistId, opts);
  };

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
    if (activeTab === "webdav") void refreshWebDAV();
    else if (activeTab === "gist") void refreshGists();
    else void refreshLocalBackups();
  };

  return (
    <>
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
              onClick={() => openExport("file")}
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
              onClick={() => openExport("webdav")}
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
              onClick={() => openExport("gist")}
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
                onClick={() => void handleRestoreFromFile()}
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
                onChange={setActiveTab}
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
                  onRetry={() => void loadWebDAVConfig()}
                  className="rounded-lg border border-border py-8"
                />
              ) : !webdavConfigured ? (
                <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center">
                  <Cloud className="h-5 w-5 text-muted-foreground" aria-hidden />
                  <p className="text-xs text-muted-foreground">{t("backup.unconfiguredWebDAV")}</p>
                  <Button type="button" variant="outline" size="sm" onClick={() => setWebDAVDialogOpen(true)}>
                    {t("backup.dest.configure")}
                  </Button>
                </div>
              ) : (
                <AsyncState
                  status={webdavLoad.status}
                  error={webdavLoad.error}
                  onRetry={() => void refreshWebDAV()}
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
                            <span
                              className="truncate font-mono text-xs font-medium text-foreground"
                              title={backup.name}
                            >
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
                          onClick={() => handleRestoreWebDAV(backup)}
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
                  <Button type="button" variant="outline" size="sm" onClick={signInGitHub}>
                    {t("backup.gistLogin")}
                  </Button>
                </div>
              ) : (
                <AsyncState
                  status={gistLoad.status}
                  error={gistLoad.error}
                  onRetry={() => void refreshGists()}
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
                              onClick={() => handleRestoreGist(gist)}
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
                  onRetry={() => void retryLocalDir()}
                  className="rounded-lg border border-border py-8"
                />
              ) : !localDir ? (
                <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center">
                  <FolderOpen className="h-5 w-5 text-muted-foreground" aria-hidden />
                  <p className="text-xs text-muted-foreground">{t("backup.unconfiguredLocal")}</p>
                  <Button type="button" variant="outline" size="sm" onClick={pickLocalDir}>
                    {t("backup.dest.chooseFolder")}
                  </Button>
                </div>
              ) : (
                <AsyncState
                  status={localLoad.status}
                  error={localLoad.error}
                  onRetry={() => void refreshLocalBackups()}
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
                            <span
                              className="truncate font-mono text-xs font-medium text-foreground"
                              title={backup.name}
                            >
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
                          onClick={() => handleRestoreLocalAuto(backup)}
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

      <ExportDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        mode={exportMode}
        gists={gists}
        onGistExport={handleGistExport}
        onWebDAVExport={handleWebDAVExport}
        webDAVDefaults={webdavExportDefaults}
      />

      {importSource && (
        <BackupImportDialog
          key={importSeq}
          open
          onOpenChange={(next) => {
            if (!next) setImportSource(null);
          }}
          source={importSource}
        />
      )}
    </>
  );
}
