import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import {
  Blocks,
  Cable,
  Download,
  Keyboard,
  Loader2,
  Lock,
  Network,
  Palette,
  Server,
  Settings2,
  Shield,
} from "lucide-react";
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Separator,
  Switch,
} from "@opskat/ui";
import { backup_svc } from "../../../wailsjs/go/models";
import { SecretInput } from "@/components/SecretInput";
import { Segmented, type SegmentedOption } from "@/components/asset/fields";
import { useAssetStore } from "@/stores/assetStore";
import { applyShortcutsBackup } from "@/stores/shortcutStore";
import { useTerminalThemeStore } from "@/stores/terminalThemeStore";
import { errorMessage } from "@/lib/errorMessage";
import { formatLocalDateTime } from "@/lib/formatDateTime";
import { emitBackupRestored } from "@/lib/backupEvents";

/** Where a backup comes from (local file, Gist, WebDAV, local auto-backup): how to decrypt-preview and restore it. */
export interface BackupImportSource {
  title: string;
  /** Shown above the password field while the backup is still encrypted. */
  passwordPrompt: string;
  successMessage: string;
  encrypted: boolean;
  /** Summary already known without a password (unencrypted file). */
  initialSummary: backup_svc.BackupSummary | null;
  preview: (password: string) => Promise<backup_svc.BackupSummary>;
  execute: (password: string, opts: backup_svc.ImportOptions) => Promise<backup_svc.ImportResult>;
}

interface BackupImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Mount a fresh dialog (new `key`) per restore so password, summary and toggles start from the defaults. */
  source: BackupImportSource;
}

interface ModuleFlags {
  importAssets: boolean;
  importCredentials: boolean;
  importForwards: boolean;
  importPolicyGroups: boolean;
  importShortcuts: boolean;
  importThemes: boolean;
}

function defaultModulesFromSummary(summary: backup_svc.BackupSummary | null): ModuleFlags {
  if (!summary) {
    return {
      importAssets: false,
      importCredentials: false,
      importForwards: false,
      importPolicyGroups: false,
      importShortcuts: false,
      importThemes: false,
    };
  }
  return {
    importAssets:
      (summary.asset_count ?? 0) > 0 ||
      (summary.group_count ?? 0) > 0 ||
      (summary.agent_source_count ?? 0) > 0 ||
      (summary.custom_type_count ?? 0) > 0,
    importCredentials: Boolean(summary.includes_credentials),
    importForwards: (summary.forward_count ?? 0) > 0,
    importPolicyGroups: (summary.policy_group_count ?? 0) > 0,
    importShortcuts: Boolean(summary.has_shortcuts),
    importThemes: Boolean(summary.has_custom_themes),
  };
}

function safeFormatExportedAt(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatLocalDateTime(iso);
}

async function applyImportResult(result: backup_svc.ImportResult) {
  if (result.shortcuts) {
    try {
      applyShortcutsBackup(result.shortcuts);
    } catch {
      // ignore parse errors
    }
  }

  if (result.custom_themes) {
    try {
      const themes = JSON.parse(result.custom_themes);
      const store = useTerminalThemeStore.getState();
      for (const theme of themes) {
        if (store.customThemes.some((existing) => existing.id === theme.id)) store.updateCustomTheme(theme);
        else store.addCustomTheme(theme);
      }
    } catch {
      // ignore parse errors
    }
  }
}

export function BackupImportDialog({ open, onOpenChange, source }: BackupImportDialogProps) {
  const { t } = useTranslation();
  const { refresh } = useAssetStore();

  const [password, setPassword] = useState("");
  const [decrypting, setDecrypting] = useState(false);
  const [decryptError, setDecryptError] = useState("");
  const [summary, setSummary] = useState<backup_svc.BackupSummary | null>(source.initialSummary);
  const [importing, setImporting] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);

  const [modules, setModules] = useState<ModuleFlags>(() => defaultModulesFromSummary(source.initialSummary));
  const [mode, setMode] = useState<"merge" | "replace">("merge");

  const needsDecrypt = source.encrypted && !summary;

  const modeOptions: SegmentedOption<"merge" | "replace">[] = useMemo(
    () => [
      { value: "merge", label: t("backup.modeMerge"), testid: "backup-mode-merge" },
      { value: "replace", label: t("backup.modeReplace"), testid: "backup-mode-replace" },
    ],
    [t]
  );

  const hasAssetsSection = Boolean(
    summary &&
    ((summary.asset_count ?? 0) > 0 ||
      (summary.group_count ?? 0) > 0 ||
      (summary.agent_source_count ?? 0) > 0 ||
      (summary.custom_type_count ?? 0) > 0)
  );
  const hasCredentialsSection = Boolean(summary?.includes_credentials);
  const hasForwardsSection = Boolean(summary && (summary.forward_count ?? 0) > 0);
  const hasPolicyGroupsSection = Boolean(summary && (summary.policy_group_count ?? 0) > 0);
  const hasShortcutsSection = Boolean(summary?.has_shortcuts);
  const hasThemesSection = Boolean(summary?.has_custom_themes);

  const selectedModuleLabels = useMemo(() => {
    const labels: string[] = [];
    if (hasAssetsSection && modules.importAssets) {
      labels.push(t("backup.importAssets"));
      if ((summary?.agent_source_count ?? 0) > 0) labels.push(t("backup.importAgentSources"));
      if ((summary?.custom_type_count ?? 0) > 0) labels.push(t("backup.importCustomTypes"));
    }
    if (hasCredentialsSection && modules.importCredentials) labels.push(t("backup.importCredentials"));
    if (hasForwardsSection && modules.importForwards) labels.push(t("backup.importForwards"));
    if (hasPolicyGroupsSection && modules.importPolicyGroups) labels.push(t("backup.importPolicyGroups"));
    if (hasShortcutsSection && modules.importShortcuts) labels.push(t("backup.importShortcuts"));
    if (hasThemesSection && modules.importThemes) labels.push(t("backup.importThemes"));
    return labels;
  }, [
    hasAssetsSection,
    hasCredentialsSection,
    hasForwardsSection,
    hasPolicyGroupsSection,
    hasShortcutsSection,
    hasThemesSection,
    modules,
    summary,
    t,
  ]);

  const selectedModuleCount =
    (hasAssetsSection && modules.importAssets ? 1 : 0) +
    (hasCredentialsSection && modules.importCredentials ? 1 : 0) +
    (hasForwardsSection && modules.importForwards ? 1 : 0) +
    (hasPolicyGroupsSection && modules.importPolicyGroups ? 1 : 0) +
    (hasShortcutsSection && modules.importShortcuts ? 1 : 0) +
    (hasThemesSection && modules.importThemes ? 1 : 0);

  const handleDecrypt = async () => {
    setDecrypting(true);
    setDecryptError("");
    try {
      const nextSummary = await source.preview(password);
      setSummary(nextSummary);
      setModules(defaultModulesFromSummary(nextSummary));
    } catch (e) {
      setDecryptError(errorMessage(e));
    } finally {
      setDecrypting(false);
    }
  };

  const executeImport = async () => {
    setImporting(true);
    try {
      const opts = new backup_svc.ImportOptions({
        import_assets: hasAssetsSection && modules.importAssets,
        import_credentials: hasCredentialsSection && modules.importCredentials,
        import_forwards: hasForwardsSection && modules.importForwards,
        import_policy_groups: hasPolicyGroupsSection && modules.importPolicyGroups,
        import_shortcuts: hasShortcutsSection && modules.importShortcuts,
        import_themes: hasThemesSection && modules.importThemes,
        mode,
      });
      const result = await source.execute(password, opts);
      await applyImportResult(result);
      await refresh();
      emitBackupRestored();

      const parts: string[] = [];
      if (result.assets_imported > 0) parts.push(t("backup.count.assets", { count: result.assets_imported }));
      if (result.groups_imported > 0) parts.push(t("backup.count.groups", { count: result.groups_imported }));
      if (result.credentials_imported > 0)
        parts.push(t("backup.count.credentials", { count: result.credentials_imported }));
      if (result.agent_sources_imported > 0)
        parts.push(t("backup.count.agentSources", { count: result.agent_sources_imported }));
      if (result.policy_groups_imported > 0)
        parts.push(t("backup.count.policyGroups", { count: result.policy_groups_imported }));
      if (result.forwards_imported > 0) parts.push(t("backup.count.forwards", { count: result.forwards_imported }));
      if (result.custom_types_imported > 0)
        parts.push(t("backup.count.customTypes", { count: result.custom_types_imported }));
      notifySuccess(source.successMessage + (parts.length > 0 ? `: ${parts.join(", ")}` : ""));

      onOpenChange(false);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setImporting(false);
    }
  };

  const handleSubmitClick = () => {
    if (importing || selectedModuleCount === 0) return;
    if (mode === "replace") {
      setConfirmReplaceOpen(true);
      return;
    }
    void executeImport();
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && importing) return;
    onOpenChange(next);
  };

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          size="md"
          showCloseButton={!importing}
          onEscapeKeyDown={(e) => {
            if (importing) e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            if (importing) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (importing) e.preventDefault();
          }}
          data-testid="backup-import-dialog"
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Download className="h-4 w-4" aria-hidden />
              {source.title}
            </DialogTitle>
          </DialogHeader>

          {/* Decrypt step */}
          {needsDecrypt && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Lock className="h-4 w-4 shrink-0" aria-hidden />
                <span>{source.passwordPrompt}</span>
              </div>
              <div className="flex items-center gap-2">
                <SecretInput
                  wrapperClassName="flex-1"
                  placeholder={t("backup.password")}
                  value={password}
                  disabled={decrypting}
                  aria-invalid={decryptError ? true : undefined}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setDecryptError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && password && !decrypting) void handleDecrypt();
                  }}
                />
                <Button type="button" onClick={() => void handleDecrypt()} disabled={decrypting || !password}>
                  {decrypting && <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />}
                  {t("backup.decryptPreview")}
                </Button>
              </div>
              {decryptError && (
                <p role="alert" className="text-xs text-destructive">
                  {decryptError}
                </p>
              )}
            </div>
          )}

          {/* Summary & module selection */}
          {summary && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <span>
                  {t("backup.backupFrom")}:{" "}
                  <span className="font-mono text-xs text-foreground">{safeFormatExportedAt(summary.exported_at)}</span>
                </span>
                {summary.version && <span className="text-xs">(v{summary.version})</span>}
              </div>

              <Separator />

              <div className="space-y-3">
                {/* Assets & Groups */}
                {hasAssetsSection && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Server className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <Label htmlFor="backup-import-assets" className="text-sm">
                        {t("backup.importAssets")}
                        <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                          ({t("backup.count.assets", { count: summary.asset_count })},{" "}
                          {t("backup.count.groups", { count: summary.group_count })})
                        </span>
                      </Label>
                    </div>
                    <Switch
                      id="backup-import-assets"
                      disabled={importing}
                      checked={modules.importAssets}
                      onCheckedChange={(checked) => setModules((m) => ({ ...m, importAssets: checked }))}
                    />
                  </div>
                )}

                {/* SSH Agent Sources — restored together with assets */}
                {(summary.agent_source_count ?? 0) > 0 && (
                  <div
                    className="flex items-center justify-between gap-3 pl-6"
                    data-testid="backup-summary-agent-sources"
                  >
                    <div className="flex items-center gap-2">
                      <Cable className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="text-xs text-foreground">
                        {t("backup.importAgentSources")}
                        <span className="ml-1.5 text-muted-foreground">
                          ({t("backup.count.agentSources", { count: summary.agent_source_count })})
                        </span>
                      </span>
                    </div>
                    <span className="text-[11px] text-muted-foreground">{t("backup.followsAssetsHint")}</span>
                  </div>
                )}

                {/* Custom types — restored together with assets */}
                {(summary.custom_type_count ?? 0) > 0 && (
                  <div
                    className="flex items-center justify-between gap-3 pl-6"
                    data-testid="backup-summary-custom-types"
                  >
                    <div className="flex items-center gap-2">
                      <Blocks className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="text-xs text-foreground">
                        {t("backup.importCustomTypes")}
                        <span className="ml-1.5 text-muted-foreground">
                          ({t("backup.count.customTypes", { count: summary.custom_type_count })})
                        </span>
                      </span>
                    </div>
                    <span className="text-[11px] text-muted-foreground">{t("backup.followsAssetsHint")}</span>
                  </div>
                )}

                {/* Credentials */}
                {hasCredentialsSection && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Shield className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <Label htmlFor="backup-import-credentials" className="text-sm">
                        {t("backup.importCredentials")}
                        <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                          (
                          {(summary.credential_count ?? 0) > 0
                            ? t("backup.importCredentialsWithInline", { count: summary.credential_count })
                            : t("backup.importCredentialsInlineOnly")}
                          )
                        </span>
                      </Label>
                    </div>
                    <Switch
                      id="backup-import-credentials"
                      disabled={importing}
                      checked={modules.importCredentials}
                      onCheckedChange={(checked) => setModules((m) => ({ ...m, importCredentials: checked }))}
                    />
                  </div>
                )}

                {/* Port Forwarding */}
                {hasForwardsSection && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Network className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <Label htmlFor="backup-import-forwards" className="text-sm">
                        {t("backup.importForwards")}
                        <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                          ({t("backup.count.forwards", { count: summary.forward_count })})
                        </span>
                      </Label>
                    </div>
                    <Switch
                      id="backup-import-forwards"
                      disabled={importing}
                      checked={modules.importForwards}
                      onCheckedChange={(checked) => setModules((m) => ({ ...m, importForwards: checked }))}
                    />
                  </div>
                )}

                {/* Policy Groups */}
                {hasPolicyGroupsSection && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Settings2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <Label htmlFor="backup-import-policy-groups" className="text-sm">
                        {t("backup.importPolicyGroups")}
                        <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                          ({t("backup.count.policyGroups", { count: summary.policy_group_count })})
                        </span>
                      </Label>
                    </div>
                    <Switch
                      id="backup-import-policy-groups"
                      disabled={importing}
                      checked={modules.importPolicyGroups}
                      onCheckedChange={(checked) => setModules((m) => ({ ...m, importPolicyGroups: checked }))}
                    />
                  </div>
                )}

                {/* Shortcuts */}
                {hasShortcutsSection && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Keyboard className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <Label htmlFor="backup-import-shortcuts" className="text-sm">
                        {t("backup.importShortcuts")}
                      </Label>
                    </div>
                    <Switch
                      id="backup-import-shortcuts"
                      disabled={importing}
                      checked={modules.importShortcuts}
                      onCheckedChange={(checked) => setModules((m) => ({ ...m, importShortcuts: checked }))}
                    />
                  </div>
                )}

                {/* Custom Themes */}
                {hasThemesSection && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Palette className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <Label htmlFor="backup-import-themes" className="text-sm">
                        {t("backup.importThemes")}
                      </Label>
                    </div>
                    <Switch
                      id="backup-import-themes"
                      disabled={importing}
                      checked={modules.importThemes}
                      onCheckedChange={(checked) => setModules((m) => ({ ...m, importThemes: checked }))}
                    />
                  </div>
                )}

                {selectedModuleCount === 0 && (
                  <p className="text-xs text-muted-foreground">{t("backup.noModuleSelected")}</p>
                )}
              </div>

              <Separator />

              {/* Restore Mode */}
              <div className="space-y-2">
                <Label className="text-sm font-medium">{t("backup.importMode")}</Label>
                <Segmented
                  value={mode}
                  onChange={(v) => {
                    if (!importing) setMode(v);
                  }}
                  options={modeOptions}
                  aria-label={t("backup.importMode")}
                />
                {mode === "replace" && (
                  <p className="rounded-md bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                    {t("backup.replaceWarning")}
                  </p>
                )}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={importing} onClick={() => handleOpenChange(false)}>
              {t("action.cancel")}
            </Button>
            {summary && (
              <Button
                type="button"
                variant={mode === "replace" ? "destructive" : "default"}
                onClick={handleSubmitClick}
                disabled={importing || selectedModuleCount === 0}
                data-testid="backup-import-submit"
              >
                {importing ? (
                  <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />
                ) : (
                  <Download className="mr-1 h-4 w-4" aria-hidden />
                )}
                {importing ? t("backup.importing") : t("backup.import")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmReplaceOpen}
        onOpenChange={setConfirmReplaceOpen}
        title={t("backup.replaceConfirmTitle")}
        description={
          <div className="space-y-2">
            <p>{t("backup.replaceConfirmDesc")}</p>
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-foreground">
              {selectedModuleLabels.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
          </div>
        }
        cancelText={t("action.cancel")}
        confirmText={t("backup.replaceConfirmAction")}
        variant="destructive"
        confirmTestId="backup-replace-confirm"
        onConfirm={() => {
          setConfirmReplaceOpen(false);
          void executeImport();
        }}
      />
    </>
  );
}
