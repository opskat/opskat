import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@opskat/ui";
import { type AsyncStatus } from "@/components/common/AsyncState";
import { AutoBackupCard } from "@/components/settings/AutoBackupCard";
import { BackupDestinationsCard } from "@/components/settings/BackupDestinationsCard";
import { BackupSnapshotsCard, type SnapshotSourceTab } from "@/components/settings/BackupSnapshotsCard";
import {
  WebDAVConfigDialog,
  type WebDAVAuthType,
  type WebDAVFormValues,
} from "@/components/settings/WebDAVConfigDialog";
import { ExportDialog, type WebDAVExportDefaults } from "@/components/settings/ExportDialog";
import { BackupImportDialog, type BackupImportSource } from "@/components/settings/BackupImportDialog";
import {
  CancelGitHubAuth,
  ClearGitHubToken,
  ClearWebDAVConfig,
  ExecuteImportFile,
  ExportToGist,
  ExportToWebDAV,
  GetAutoBackupSettings,
  GetGitHubToken,
  GetGitHubUser,
  GetStoredGitHubUser,
  GetWebDAVConfig,
  ImportFromGist,
  ImportFromWebDAV,
  ListBackupGists,
  ListLocalAutoBackups,
  ListWebDAVBackups,
  OpenDirectory,
  PreviewGistBackup,
  PreviewImportFile,
  PreviewWebDAVBackup,
  SaveAutoBackupSettings,
  SaveGitHubToken,
  SelectAutoBackupDirectory,
  SelectImportFile,
  StartGitHubDeviceFlow,
  WaitGitHubDeviceAuth,
} from "../../../wailsjs/go/system/System";
import { backup_svc, system } from "../../../wailsjs/go/models";
import { BrowserOpenURL, EventsOn } from "../../../wailsjs/runtime/runtime";
import { notifyCopied, notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";

const GITHUB_TOKEN_INVALID_MARKER = "[GITHUB_TOKEN_INVALID]";
const GITHUB_AUTH_CANCELED_MARKER = "[GITHUB_AUTH_CANCELED]";

const emptyWebDAVForm: WebDAVFormValues = {
  url: "",
  authType: "basic",
  username: "",
  password: "",
  token: "",
};

const emptyWebDAVExportDefaults: WebDAVExportDefaults = {
  configured: false,
  password: "",
  includeCredentials: false,
  includeForwards: true,
  includePolicyGroups: true,
  includeShortcuts: false,
  includeThemes: false,
};

export function BackupSection() {
  const { t } = useTranslation();

  // Shared dialogs
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [exportDialogMode, setExportDialogMode] = useState<"file" | "gist" | "webdav">("file");
  const [webdavDialogOpen, setWebdavDialogOpen] = useState(false);

  // Restore dialog (local file, WebDAV, Gist, local auto-backup share one dialog).
  // Mounted only while open: closing drops the source and the dialog's password / decrypted summary.
  const [importSource, setImportSource] = useState<BackupImportSource | null>(null);
  const [importSeq, setImportSeq] = useState(0);

  // Auto-backup coordination (shared localDir & enabled targets for impact warnings)
  const [autoBackupSettings, setAutoBackupSettings] = useState<system.AutoBackupSettings | null>(null);
  const [autoBackupMetaLoad, setAutoBackupMetaLoad] = useState<{ status: AsyncStatus; error: string | null }>({
    status: "loading",
    error: null,
  });
  const [autoBackupSyncVersion, setAutoBackupSyncVersion] = useState(0);
  const [localDirUpdating, setLocalDirUpdating] = useState(false);

  // GitHub auth
  const [ghToken, setGhToken] = useState("");
  const [ghUser, setGhUser] = useState("");
  const [deviceFlowOpen, setDeviceFlowOpen] = useState(false);
  const [deviceFlowInfo, setDeviceFlowInfo] = useState<backup_svc.DeviceFlowInfo | null>(null);
  const [ghLoggingIn, setGhLoggingIn] = useState(false);

  // WebDAV stored config
  const [webdavConfigLoad, setWebDAVConfigLoad] = useState<{ status: AsyncStatus; error: string | null }>({
    status: "loading",
    error: null,
  });
  const [webdavConfigured, setWebDAVConfigured] = useState(false);
  const [webdavForm, setWebDAVForm] = useState<WebDAVFormValues>(emptyWebDAVForm);
  const [webDAVExportDefaults, setWebDAVExportDefaults] = useState<WebDAVExportDefaults>(emptyWebDAVExportDefaults);

  // Unified snapshots state
  const [activeSnapshotTab, setActiveSnapshotTab] = useState<SnapshotSourceTab>("webdav");
  const [webdavBackups, setWebDAVBackups] = useState<backup_svc.WebDAVBackupInfo[]>([]);
  const [webdavLoad, setWebDAVLoad] = useState<{ status: AsyncStatus; error: string | null }>({
    status: "loading",
    error: null,
  });
  const [gists, setGists] = useState<backup_svc.GistInfo[]>([]);
  const [gistLoad, setGistLoad] = useState<{ status: AsyncStatus; error: string | null }>({
    status: "loading",
    error: null,
  });
  const [localBackups, setLocalBackups] = useState<system.LocalAutoBackupInfo[]>([]);
  const [localLoad, setLocalLoad] = useState<{ status: AsyncStatus; error: string | null }>({
    status: "loading",
    error: null,
  });

  const localDir = autoBackupSettings?.localDir ?? "";

  // Load auto-backup settings (for Destinations localDir & Clear/Logout impact checks)
  const loadAutoBackupMeta = useCallback(async () => {
    try {
      setAutoBackupSettings(await GetAutoBackupSettings());
      setAutoBackupMetaLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      setAutoBackupMetaLoad({ status: "error", error: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await loadAutoBackupMeta();
    })();
  }, [loadAutoBackupMeta]);

  const retryAutoBackupMeta = () => {
    setAutoBackupMetaLoad({ status: "loading", error: null });
    void loadAutoBackupMeta();
  };

  // Load GitHub token on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = await GetGitHubToken();
        const user = await GetStoredGitHubUser();
        if (cancelled) return;
        if (token) {
          setGhToken(token);
          setGhUser(user || "");
          GetGitHubUser(token)
            .then((u) => {
              if (cancelled) return;
              setGhUser(u.login);
              SaveGitHubToken(token, u.login).catch(() => {});
            })
            .catch((e: unknown) => {
              if (cancelled) return;
              if (errorMessage(e).includes(GITHUB_TOKEN_INVALID_MARKER)) {
                setGhToken("");
                setGhUser("");
                setGists([]);
                ClearGitHubToken().catch(() => {});
                setAutoBackupSyncVersion((v) => v + 1);
                toast.warning(t("backup.gistTokenExpired"));
              }
            });
        }
      } catch {
        // Not configured
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [t]);

  // Load WebDAV config
  const loadWebDAVConfig = useCallback(async () => {
    try {
      const cfg = await GetWebDAVConfig();
      const known: ReadonlyArray<WebDAVAuthType> = ["none", "basic", "bearer"];
      const incoming = cfg?.authType ?? "";
      const authType: WebDAVAuthType = known.includes(incoming as WebDAVAuthType)
        ? (incoming as WebDAVAuthType)
        : "basic";
      setWebDAVForm({
        url: cfg?.url || "",
        authType,
        username: cfg?.username || "",
        password: cfg?.password || "",
        token: cfg?.token || "",
      });
      setWebDAVConfigured(!!cfg?.configured);
      setWebDAVExportDefaults({
        configured: !!cfg?.exportDefaultsConfigured,
        password: cfg?.exportPassword || "",
        includeCredentials: !!cfg?.exportIncludeCredentials,
        includeForwards: cfg?.exportDefaultsConfigured ? !!cfg?.exportIncludeForwards : true,
        includePolicyGroups: cfg?.exportDefaultsConfigured ? !!cfg?.exportIncludePolicyGroups : true,
        includeShortcuts: !!cfg?.exportIncludeShortcuts,
        includeThemes: !!cfg?.exportIncludeThemes,
      });
      setWebDAVConfigLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      setWebDAVConfigLoad({ status: "error", error: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await loadWebDAVConfig();
    })();
  }, [loadWebDAVConfig]);

  const retryWebDAVConfig = () => {
    setWebDAVConfigLoad({ status: "loading", error: null });
    void loadWebDAVConfig();
  };

  // Load snapshots: WebDAV
  const loadWebDAVBackups = useCallback(async () => {
    if (!webdavConfigured) return;
    try {
      const list = await ListWebDAVBackups();
      setWebDAVBackups(list || []);
      setWebDAVLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      setWebDAVBackups([]);
      setWebDAVLoad({ status: "error", error: errorMessage(e) });
    }
  }, [webdavConfigured]);

  useEffect(() => {
    void (async () => {
      await loadWebDAVBackups();
    })();
  }, [loadWebDAVBackups]);

  const refreshWebDAVBackups = () => {
    if (!webdavConfigured) return;
    setWebDAVLoad({ status: "loading", error: null });
    void loadWebDAVBackups();
  };

  // Load snapshots: GitHub Gist
  const loadGists = useCallback(async () => {
    if (!ghToken) return;
    try {
      const list = await ListBackupGists(ghToken);
      setGists(list || []);
      setGistLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      setGists([]);
      setGistLoad({ status: "error", error: errorMessage(e) });
    }
  }, [ghToken]);

  useEffect(() => {
    void (async () => {
      await loadGists();
    })();
  }, [loadGists]);

  const refreshGists = () => {
    if (!ghToken) return;
    setGistLoad({ status: "loading", error: null });
    void loadGists();
  };

  // Load snapshots: Local auto-backups
  const loadLocalBackups = useCallback(async () => {
    if (!localDir) return;
    try {
      const list = await ListLocalAutoBackups();
      setLocalBackups(list || []);
      setLocalLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      setLocalBackups([]);
      setLocalLoad({ status: "error", error: errorMessage(e) });
    }
  }, [localDir]);

  useEffect(() => {
    void (async () => {
      await loadLocalBackups();
    })();
  }, [loadLocalBackups]);

  useEffect(() => {
    if (!localDir) return;
    const cancel = EventsOn("autobackup:status", () => {
      void loadLocalBackups();
    });
    return () => {
      cancel?.();
    };
  }, [localDir, loadLocalBackups]);

  const refreshLocalBackups = () => {
    if (!localDir) return;
    setLocalLoad({ status: "loading", error: null });
    void loadLocalBackups();
  };

  // Restore helper
  const openImport = (source: BackupImportSource) => {
    setImportSource(source);
    setImportSeq((n) => n + 1);
  };

  // --- Destinations handlers ---
  const handlePickLocalDir = async () => {
    if (localDirUpdating) return;
    setLocalDirUpdating(true);
    try {
      const dir = await SelectAutoBackupDirectory();
      if (!dir) return;
      const current = (await GetAutoBackupSettings()) ?? autoBackupSettings;
      const input = new system.AutoBackupSaveInput({
        enabled: current?.enabled ?? false,
        password: "",
        intervalMinutes: current?.intervalMinutes || 30,
        keep: current?.keep || 10,
        targets: current?.targets ?? [],
        localDir: dir,
      });
      await SaveAutoBackupSettings(input);
      notifySuccess(t("backup.dest.localFolderSaved"));
      await loadAutoBackupMeta();
      setAutoBackupSyncVersion((v) => v + 1);
      setLocalLoad({ status: "loading", error: null });
      const list = await ListLocalAutoBackups();
      setLocalBackups(list || []);
      setLocalLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setLocalDirUpdating(false);
    }
  };

  const handleOpenLocalDir = async () => {
    if (!localDir) return;
    try {
      await OpenDirectory(localDir);
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  };

  const handleWebDAVSaved = async () => {
    await loadWebDAVConfig();
    setWebDAVLoad({ status: "loading", error: null });
    try {
      const list = await ListWebDAVBackups();
      setWebDAVBackups(list || []);
      setWebDAVLoad({ status: "ready", error: null });
    } catch (e: unknown) {
      setWebDAVBackups([]);
      setWebDAVLoad({ status: "error", error: errorMessage(e) });
    }
    setAutoBackupSyncVersion((v) => v + 1);
  };

  const handleClearWebDAV = async () => {
    try {
      await ClearWebDAVConfig();
      setWebDAVConfigured(false);
      setWebDAVForm(emptyWebDAVForm);
      setWebDAVBackups([]);
      setWebDAVExportDefaults(emptyWebDAVExportDefaults);
      setAutoBackupSyncVersion((v) => v + 1);
      notifySuccess(t("backup.webdavCleared"));
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  };

  // --- GitHub Auth ---
  const handleGitHubLogin = async () => {
    setGhLoggingIn(true);
    try {
      const info = await StartGitHubDeviceFlow();
      setDeviceFlowInfo(info);
      setDeviceFlowOpen(true);

      const token = await WaitGitHubDeviceAuth(info.deviceCode, info.interval);
      setDeviceFlowOpen(false);
      setGistLoad({ status: "loading", error: null });
      setGhToken(token);

      const user = await GetGitHubUser(token);
      setGhUser(user.login);
      await SaveGitHubToken(token, user.login);
      setAutoBackupSyncVersion((v) => v + 1);
      notifySuccess(t("backup.gistLoggedIn", { user: user.login }));
    } catch (e: unknown) {
      if (!errorMessage(e).includes(GITHUB_AUTH_CANCELED_MARKER)) {
        toast.error(errorMessage(e));
      }
    } finally {
      setDeviceFlowOpen(false);
      setGhLoggingIn(false);
    }
  };

  const handleGitHubLogout = async () => {
    try {
      await ClearGitHubToken();
      setGhToken("");
      setGhUser("");
      setGists([]);
      setAutoBackupSyncVersion((v) => v + 1);
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  };

  const handleCancelDeviceFlow = () => {
    CancelGitHubAuth().catch(() => {});
    setDeviceFlowOpen(false);
  };

  // --- Manual backup & restore handlers ---
  const handleFileExport = () => {
    setExportDialogMode("file");
    setExportDialogOpen(true);
  };

  const handleWebDAVPush = () => {
    if (!webdavConfigured) {
      setWebdavDialogOpen(true);
      return;
    }
    setExportDialogMode("webdav");
    setExportDialogOpen(true);
  };

  const handleGistPush = () => {
    if (!ghToken) {
      void handleGitHubLogin();
      return;
    }
    setExportDialogMode("gist");
    setExportDialogOpen(true);
  };

  const handleFileRestore = async () => {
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

  const handleWebDAVExport = async (password: string, opts: backup_svc.ExportOptions) => {
    if (!password) throw new Error(t("backup.passwordRequired"));
    await ExportToWebDAV(password, opts);
    setWebDAVExportDefaults({
      configured: true,
      password,
      includeCredentials: opts.include_credentials,
      includeForwards: opts.include_forwards,
      includePolicyGroups: opts.include_policy_groups,
      includeShortcuts: opts.include_shortcuts,
      includeThemes: opts.include_themes,
    });
    await loadWebDAVBackups();
  };

  const handleGistExport = async (password: string, gistId: string, opts: backup_svc.ExportOptions) => {
    if (!password) throw new Error(t("backup.passwordRequired"));
    await ExportToGist(password, ghToken, gistId, opts);
    await loadGists();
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

  const autoBackupTargets = autoBackupSettings?.targets ?? [];
  const autoBackupUsesWebDAV = Boolean(autoBackupSettings?.enabled && autoBackupTargets.includes("webdav"));
  const autoBackupUsesGist = Boolean(autoBackupSettings?.enabled && autoBackupTargets.includes("gist"));

  return (
    <>
      {/* 1. Shared Backup Destinations */}
      <BackupDestinationsCard
        localDirLoad={autoBackupMetaLoad}
        onRetryLocalDir={retryAutoBackupMeta}
        localDir={localDir}
        localDirUpdating={localDirUpdating}
        onPickLocalDir={() => void handlePickLocalDir()}
        onOpenLocalDir={() => void handleOpenLocalDir()}
        webdavLoad={webdavConfigLoad}
        webdavConfigured={webdavConfigured}
        webdavURL={webdavForm.url}
        webdavAuthType={webdavForm.authType}
        autoBackupUsesWebDAV={autoBackupUsesWebDAV}
        onRetryWebDAVConfig={retryWebDAVConfig}
        onConfigureWebDAV={() => setWebdavDialogOpen(true)}
        onClearWebDAV={handleClearWebDAV}
        ghToken={ghToken}
        ghUser={ghUser}
        ghLoggingIn={ghLoggingIn}
        autoBackupUsesGist={autoBackupUsesGist}
        onGitHubLogin={() => void handleGitHubLogin()}
        onGitHubLogout={handleGitHubLogout}
      />

      {/* 2. Automatic Backup */}
      <AutoBackupCard
        onConfigureWebDAV={() => setWebdavDialogOpen(true)}
        onSignInGitHub={() => void handleGitHubLogin()}
        onSettingsSaved={(s) => {
          setAutoBackupSettings(s);
          if (s.localDir) {
            setLocalLoad({ status: "loading", error: null });
            void loadLocalBackups();
          }
        }}
        externalSyncVersion={autoBackupSyncVersion}
      />

      {/* 3. Manual Backup & Unified Snapshots Restore */}
      <BackupSnapshotsCard
        activeTab={activeSnapshotTab}
        onActiveTabChange={setActiveSnapshotTab}
        webdavConfigLoad={webdavConfigLoad}
        onRetryWebDAVConfig={retryWebDAVConfig}
        webdavConfigured={webdavConfigured}
        webdavBackups={webdavBackups}
        webdavLoad={webdavLoad}
        onRefreshWebDAV={refreshWebDAVBackups}
        onBackupToWebDAV={handleWebDAVPush}
        onRestoreWebDAV={handleRestoreWebDAV}
        onConfigureWebDAV={() => setWebdavDialogOpen(true)}
        ghSignedIn={Boolean(ghToken)}
        gists={gists}
        gistLoad={gistLoad}
        onRefreshGists={refreshGists}
        onBackupToGist={handleGistPush}
        onRestoreGist={handleRestoreGist}
        onSignInGitHub={() => void handleGitHubLogin()}
        localDirLoad={autoBackupMetaLoad}
        onRetryLocalDir={retryAutoBackupMeta}
        localDir={localDir}
        localBackups={localBackups}
        localLoad={localLoad}
        onRefreshLocal={refreshLocalBackups}
        onRestoreLocalAuto={handleRestoreLocalAuto}
        onPickLocalDir={() => void handlePickLocalDir()}
        onExportToFile={handleFileExport}
        onRestoreFromFile={() => void handleFileRestore()}
      />

      {/* WebDAV Config Dialog */}
      <WebDAVConfigDialog
        open={webdavDialogOpen}
        onOpenChange={setWebdavDialogOpen}
        initial={webdavForm}
        onSaved={handleWebDAVSaved}
      />

      {/* Export / Manual Backup Dialog */}
      <ExportDialog
        open={exportDialogOpen}
        onOpenChange={setExportDialogOpen}
        mode={exportDialogMode}
        gists={gists}
        onGistExport={handleGistExport}
        onWebDAVExport={handleWebDAVExport}
        webDAVDefaults={webDAVExportDefaults}
      />

      {/* Unified Restore Dialog */}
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

      {/* GitHub Device Flow Dialog */}
      <Dialog
        open={deviceFlowOpen}
        onOpenChange={(next) => {
          if (!next) handleCancelDeviceFlow();
        }}
      >
        <DialogContent className="sm:max-w-sm" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("backup.deviceFlow")}</DialogTitle>
            <DialogDescription>{t("backup.deviceFlowDesc")}</DialogDescription>
          </DialogHeader>
          {deviceFlowInfo && (
            <div className="space-y-4">
              <div className="flex items-center justify-center gap-2">
                <code className="rounded bg-muted px-3 py-2 font-mono text-2xl font-bold tracking-widest">
                  {deviceFlowInfo.userCode}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("backup.deviceFlowCopyCode")}
                  title={t("backup.deviceFlowCopyCode")}
                  onClick={() => {
                    navigator.clipboard.writeText(deviceFlowInfo.userCode);
                    notifyCopied(t("action.copied"));
                  }}
                >
                  <Copy className="h-4 w-4" aria-hidden />
                </Button>
              </div>
              <Button
                type="button"
                className="w-full gap-1"
                onClick={() => BrowserOpenURL(deviceFlowInfo.verificationUri)}
              >
                <ExternalLink className="h-4 w-4" aria-hidden />
                {t("backup.deviceFlowOpen")}
              </Button>
              <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                {t("backup.deviceFlowWaiting")}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={handleCancelDeviceFlow}>
              {t("action.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
