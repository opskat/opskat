import { useState, useMemo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import { useCopyText } from "@/hooks/useCopyText";
import {
  AlertTriangle,
  Copy,
  Keyboard,
  Loader2,
  Network,
  Palette,
  Settings2,
  Shield,
  Shuffle,
  Upload,
} from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from "@opskat/ui";
import { SecretInput } from "@/components/SecretInput";
import { Segmented, type SegmentedOption } from "@/components/asset/fields";
import { backup_svc } from "../../../wailsjs/go/models";
import { ExportToFile } from "../../../wailsjs/go/system/System";
import { AssetMultiSelect } from "@/components/asset/AssetMultiSelect";
import { useAssetStore } from "@/stores/assetStore";
import { useShortcutStore, serializeShortcutsForBackup } from "@/stores/shortcutStore";
import { useTerminalThemeStore } from "@/stores/terminalThemeStore";
import { errorMessage } from "@/lib/errorMessage";
import { formatLocalDateTime } from "@/lib/formatDateTime";

export interface WebDAVExportDefaults {
  configured: boolean;
  password: string;
  includeCredentials: boolean;
  includeForwards: boolean;
  includePolicyGroups: boolean;
  includeShortcuts: boolean;
  includeThemes: boolean;
}

interface ExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "file" | "gist" | "webdav";
  gists?: backup_svc.GistInfo[];
  onGistExport?: (password: string, gistId: string, opts: backup_svc.ExportOptions) => Promise<void>;
  onWebDAVExport?: (password: string, opts: backup_svc.ExportOptions) => Promise<void>;
  webDAVDefaults?: WebDAVExportDefaults;
}

type AssetSelectionMode = "all" | "specific";

function generatePassword(length = 20): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*";
  const arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => chars[b % chars.length]).join("");
}

function safeFormatTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatLocalDateTime(iso);
}

export function ExportDialog({
  open,
  onOpenChange,
  mode,
  gists = [],
  onGistExport,
  onWebDAVExport,
  webDAVDefaults,
}: ExportDialogProps) {
  const { t } = useTranslation();
  const { assets } = useAssetStore();
  const { shortcuts, mouseShortcuts } = useShortcutStore();
  const { customThemes } = useTerminalThemeStore();
  const copyText = useCopyText();

  const [selectionMode, setSelectionMode] = useState<AssetSelectionMode>("all");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [targetGistId, setTargetGistId] = useState<string>("__new__");

  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [includeForwards, setIncludeForwards] = useState(true);
  const [includePolicyGroups, setIncludePolicyGroups] = useState(true);
  const [includeShortcuts, setIncludeShortcuts] = useState(false);
  const [includeThemes, setIncludeThemes] = useState(false);

  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [exporting, setExporting] = useState(false);

  const requiresPassword = mode !== "file" || includeCredentials;

  const [prevSync, setPrevSync] = useState<{
    open: boolean;
    mode?: "file" | "gist" | "webdav";
    webDAVDefaults?: WebDAVExportDefaults;
  }>({ open: false });
  if (open !== prevSync.open || mode !== prevSync.mode || webDAVDefaults !== prevSync.webDAVDefaults) {
    setPrevSync({ open, mode, webDAVDefaults });
    if (open) {
      setSelectionMode("all");
      setSelectedIds([]);
      setTargetGistId("__new__");
      if (mode === "webdav" && webDAVDefaults?.configured) {
        setIncludeCredentials(webDAVDefaults.includeCredentials);
        setIncludeForwards(webDAVDefaults.includeForwards);
        setIncludePolicyGroups(webDAVDefaults.includePolicyGroups);
        setIncludeShortcuts(webDAVDefaults.includeShortcuts);
        setIncludeThemes(webDAVDefaults.includeThemes);
        setPassword(webDAVDefaults.password);
      } else {
        setIncludeCredentials(false);
        setIncludeForwards(true);
        setIncludePolicyGroups(true);
        setIncludeShortcuts(false);
        setIncludeThemes(false);
        setPassword("");
      }
      setShowPassword(false);
    } else {
      // 关闭即清掉密码，不让它留在已关闭的弹窗状态里。
      setPassword("");
      setShowPassword(false);
    }
  }

  const selectAll = () => setSelectedIds(assets.map((a) => a.ID));
  const selectNone = () => setSelectedIds([]);

  const scopeOptions: SegmentedOption<AssetSelectionMode>[] = useMemo(
    () => [
      { value: "all", label: t("backup.allAssets"), testid: "export-scope-all" },
      {
        value: "specific",
        label: t("backup.selectedAssets", {
          count: selectionMode === "specific" ? selectedIds.length : assets.length,
        }),
        testid: "export-scope-specific",
      },
    ],
    [t, selectionMode, selectedIds.length, assets.length]
  );

  const handleScopeChange = (next: AssetSelectionMode) => {
    setSelectionMode(next);
    if (next === "specific" && selectedIds.length === 0) {
      selectAll();
    }
  };

  const canExport = useMemo(() => {
    if (requiresPassword && !password) return false;
    if (selectionMode === "specific" && selectedIds.length === 0) return false;
    return true;
  }, [password, requiresPassword, selectionMode, selectedIds]);

  const buildOptions = useCallback((): backup_svc.ExportOptions => {
    const opts = new backup_svc.ExportOptions();
    opts.asset_ids = selectionMode === "all" ? [] : selectedIds;
    opts.include_credentials = includeCredentials;
    opts.include_forwards = includeForwards;
    opts.include_policy_groups = includePolicyGroups;
    opts.include_shortcuts = includeShortcuts;
    opts.include_themes = includeThemes;

    if (includeShortcuts) {
      const serialized = serializeShortcutsForBackup(shortcuts, mouseShortcuts);
      if (serialized) {
        opts.shortcuts = serialized;
      }
    }

    if (includeThemes && customThemes.length > 0) {
      opts.custom_themes = JSON.stringify(customThemes);
    }

    return opts;
  }, [
    selectionMode,
    selectedIds,
    includeCredentials,
    includeForwards,
    includePolicyGroups,
    includeShortcuts,
    includeThemes,
    shortcuts,
    mouseShortcuts,
    customThemes,
  ]);

  const handleGeneratePassword = () => {
    setPassword(generatePassword());
    setShowPassword(true);
  };

  const handleCopyPassword = () => {
    if (!password) return;
    void copyText(password);
  };

  const handleExport = async () => {
    if (!canExport || exporting) return;
    setExporting(true);
    try {
      const opts = buildOptions();
      if (mode === "gist" && onGistExport) {
        const gistId = targetGistId === "__new__" ? "" : targetGistId;
        await onGistExport(password, gistId, opts);
      } else if (mode === "webdav" && onWebDAVExport) {
        await onWebDAVExport(password, opts);
      } else {
        const savedPath = await ExportToFile(password, opts);
        // 用户取消原生保存对话框时后端返回 ""：静默返回，不弹成功提示、不关闭弹窗。
        if (!savedPath) return;
      }
      notifySuccess(
        mode === "gist"
          ? t("backup.gistPushSuccess")
          : mode === "webdav"
            ? t("backup.webdavPushSuccess")
            : t("backup.exportSuccess")
      );
      onOpenChange(false);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && exporting) return;
    onOpenChange(next);
  };

  const dialogTitle =
    mode === "gist"
      ? t("backup.exportTitleGist")
      : mode === "webdav"
        ? t("backup.exportTitleWebDAV")
        : t("backup.exportTitleFile");

  const submitLabel =
    mode === "gist"
      ? t("backup.exportActionGist")
      : mode === "webdav"
        ? t("backup.exportActionWebDAV")
        : t("backup.exportActionFile");

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="md"
        showCloseButton={!exporting}
        className="flex max-h-[85vh] flex-col overflow-hidden"
        onEscapeKeyDown={(e) => {
          if (exporting) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (exporting) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (exporting) e.preventDefault();
        }}
        data-testid="export-dialog"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Upload className="h-4 w-4" aria-hidden />
            {dialogTitle}
          </DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          {/* Gist target selection */}
          {mode === "gist" && (
            <div className="grid gap-1.5">
              <Label>{t("backup.gistTargetLabel")}</Label>
              <Select value={targetGistId} onValueChange={setTargetGistId} disabled={exporting}>
                <SelectTrigger aria-label={t("backup.gistTargetLabel")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__new__">{t("backup.gistCreateNew")}</SelectItem>
                  {gists.map((g) => (
                    <SelectItem key={g.id} value={g.id}>
                      {t("backup.gistUpdate", {
                        desc: g.updatedAt
                          ? `${g.description || g.id} (${safeFormatTime(g.updatedAt)})`
                          : g.description || g.id,
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Asset selection */}
          <div className="space-y-2">
            <Label>{t("backup.assetSelection")}</Label>
            <Segmented
              value={selectionMode}
              onChange={(v) => {
                if (!exporting) handleScopeChange(v);
              }}
              options={scopeOptions}
              aria-label={t("backup.assetSelection")}
            />

            {selectionMode === "specific" && (
              <>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{t("backup.selectedCount", { selected: selectedIds.length, total: assets.length })}</span>
                  <span className="ml-auto flex gap-2">
                    <button
                      type="button"
                      disabled={exporting}
                      className="rounded-sm underline hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring/45 disabled:opacity-50"
                      onClick={selectAll}
                    >
                      {t("backup.selectAll")}
                    </button>
                    <button
                      type="button"
                      disabled={exporting}
                      className="rounded-sm underline hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring/45 disabled:opacity-50"
                      onClick={selectNone}
                    >
                      {t("backup.selectNone")}
                    </button>
                  </span>
                </div>
                <AssetMultiSelect
                  values={selectedIds}
                  onValuesChange={setSelectedIds}
                  activeOnly={false}
                  className="max-h-[30vh] rounded-lg border border-border p-2"
                />
              </>
            )}
          </div>

          {/* Module toggles */}
          <div className="space-y-3">
            <Label>{t("backup.exportContent")}</Label>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm">
                <Shield className="h-4 w-4 text-muted-foreground" aria-hidden />
                <Label htmlFor="export-include-credentials" className="text-sm font-normal">
                  {t("backup.includeCredentials")}
                </Label>
              </div>
              <Switch
                id="export-include-credentials"
                disabled={exporting}
                checked={includeCredentials}
                onCheckedChange={setIncludeCredentials}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm">
                <Network className="h-4 w-4 text-muted-foreground" aria-hidden />
                <Label htmlFor="export-include-forwards" className="text-sm font-normal">
                  {t("backup.includeForwards")}
                </Label>
              </div>
              <Switch
                id="export-include-forwards"
                disabled={exporting}
                checked={includeForwards}
                onCheckedChange={setIncludeForwards}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm">
                <Settings2 className="h-4 w-4 text-muted-foreground" aria-hidden />
                <Label htmlFor="export-include-policy-groups" className="text-sm font-normal">
                  {t("backup.includePolicyGroups")}
                </Label>
              </div>
              <Switch
                id="export-include-policy-groups"
                disabled={exporting}
                checked={includePolicyGroups}
                onCheckedChange={setIncludePolicyGroups}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm">
                <Keyboard className="h-4 w-4 text-muted-foreground" aria-hidden />
                <Label htmlFor="export-include-shortcuts" className="text-sm font-normal">
                  {t("backup.includeShortcuts")}
                </Label>
              </div>
              <Switch
                id="export-include-shortcuts"
                disabled={exporting}
                checked={includeShortcuts}
                onCheckedChange={setIncludeShortcuts}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm">
                <Palette className="h-4 w-4 text-muted-foreground" aria-hidden />
                <Label htmlFor="export-include-themes" className="text-sm font-normal">
                  {t("backup.includeThemes")}
                </Label>
              </div>
              <Switch
                id="export-include-themes"
                disabled={exporting}
                checked={includeThemes}
                onCheckedChange={setIncludeThemes}
              />
            </div>
          </div>

          {/* Encryption password — always shown (optional for local file without credentials, required otherwise) */}
          <div className="space-y-2">
            {includeCredentials && (
              <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/15 px-3 py-2 text-xs text-warning">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
                <span>{t("backup.credentialWarning")}</span>
              </div>
            )}
            <Label htmlFor="export-backup-password">
              {t("backup.password")}
              {!requiresPassword && (
                <span className="ml-1.5 text-xs font-normal text-muted-foreground">({t("settings.optional")})</span>
              )}
            </Label>
            <div className="flex items-center gap-1.5">
              <SecretInput
                id="export-backup-password"
                wrapperClassName="flex-1"
                value={password}
                disabled={exporting}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={requiresPassword ? t("backup.passwordPlaceholder") : t("backup.passwordOptional")}
                reveal={showPassword}
                onRevealChange={setShowPassword}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                disabled={exporting}
                onClick={handleGeneratePassword}
                aria-label={t("backup.generatePassword")}
                title={t("backup.generatePassword")}
                data-testid="export-generate-password"
              >
                <Shuffle className="h-4 w-4" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                disabled={!password}
                onClick={handleCopyPassword}
                aria-label={t("backup.copyPassword")}
                title={t("backup.copyPassword")}
                data-testid="export-copy-password"
              >
                <Copy className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {requiresPassword ? t("backup.passwordRequiredHint") : t("backup.passwordOptionalHint")}
            </p>
          </div>
        </div>

        <DialogFooter className="shrink-0">
          <Button type="button" variant="outline" disabled={exporting} onClick={() => handleOpenChange(false)}>
            {t("action.cancel")}
          </Button>
          <Button type="button" onClick={() => void handleExport()} disabled={exporting || !canExport}>
            {exporting ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />
                {t("backup.exporting")}
              </>
            ) : (
              <>
                <Upload className="mr-1 h-4 w-4" aria-hidden />
                {submitLabel}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
