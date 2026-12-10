import { useState, useEffect } from "react";
import { AsyncState } from "@/components/common/AsyncState";
import { useAsyncList } from "@/hooks/useAsyncList";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import {
  RefreshCw,
  Puzzle,
  Plus,
  MoreVertical,
  Info,
  Trash2,
  FolderOpen,
  FileArchive,
  ShieldAlert,
  ArrowUpCircle,
  Loader2,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Button,
  Switch,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogCancel,
  AlertDialogAction,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Separator,
} from "@opskat/ui";
import i18n from "@/i18n";
import { ListInstalledExtensions } from "../../../wailsjs/go/extension/Extension";
import {
  ReloadExtensions,
  InstallExtension,
  InstallExtensionFromDirectory,
  UninstallExtension,
  EnableExtension,
  DisableExtension,
  GetExtensionDetail,
  InstallStoreExtension,
  GetCommandReviewState,
} from "../../../wailsjs/go/extension/Extension";
import type { extstore_svc } from "../../../wailsjs/go/models";
import { EXTENSION_MIRROR_SETTING_ID, revealSettingRow } from "./downloadMirror";
import { ExtensionMirrorSettings } from "./ExtensionMirrorSettings";
import { ExtensionSettingsForm } from "./ExtensionSettingsForm";
import { ExtensionStore, InstallFailed, InstallProgress, type CardInstall, type StoreCard } from "./ExtensionStore";
import { useStoreInstalls } from "./useStoreInstalls";
import { syncExtensionUpdates, useExtensionUpdates } from "./extensionUpdates";
import { Segmented } from "@/components/asset/fields";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { localizedName } from "@/lib/commandReview";
import type { ExtPermissions } from "@/extension/types";
import { errorMessage } from "@/lib/errorMessage";

interface ExtInfo {
  name: string;
  version: string;
  icon: string;
  displayName: string;
  description: string;
  enabled: boolean;
  /** Set when the host refused the extension: it is listed but neither loaded nor toggleable. */
  loadError?: { kind: string; message: string };
  manifest?: {
    permissions?: ExtPermissions & { ai?: boolean };
    /** What the user approved at install: commandReviewer marks the extension providing the command reviewer. */
    contributes?: { commandReviewer?: boolean };
    tools?: { name: string; hostOnly?: boolean; i18n?: { description?: string } }[];
    policies?: {
      groups?: {
        id: string;
        i18n?: { name?: string };
        policy?: { allow_list?: string[]; deny_list?: string[] };
      }[];
    };
    frontend?: {
      pages?: { id: string; i18n?: { name?: string }; slot?: string }[];
    };
  };
}

type ExtensionView = "installed" | "store";

export function ExtensionSection() {
  const { t } = useTranslation();
  const [view, setView] = useState<ExtensionView>("installed");
  const [reloading, setReloading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [uninstallTarget, setUninstallTarget] = useState<ExtInfo | null>(null);
  const [cleanData, setCleanData] = useState(false);
  const [detailTarget, setDetailTarget] = useState<ExtInfo | null>(null);

  // 操作之后在后台重新拉取（列表留在原处）：失败时落到可重试的错误块，不会冒充空列表。
  const {
    items: extensions,
    load,
    refresh: loadExtensions,
  } = useAsyncList<ExtInfo>(() => ListInstalledExtensions(i18n.language));

  const handleReload = async () => {
    setReloading(true);
    try {
      await ReloadExtensions();
      loadExtensions();
      notifySuccess(t("extension.reloadSuccess"));
    } catch (e) {
      toast.error(`${t("extension.reloadError")}: ${errorMessage(e)}`);
    } finally {
      setReloading(false);
    }
  };

  const handleInstall = async (fromDir?: boolean) => {
    setInstalling(true);
    try {
      const result = fromDir ? await InstallExtensionFromDirectory() : await InstallExtension();
      if (result) {
        loadExtensions();
        notifySuccess(t("extension.installSuccess"));
      }
    } catch (e) {
      toast.error(`${t("extension.installError")}: ${errorMessage(e)}`);
    } finally {
      setInstalling(false);
    }
  };

  const handleUninstall = async () => {
    if (!uninstallTarget) return;
    try {
      await UninstallExtension(uninstallTarget.name, cleanData);
      loadExtensions();
      notifySuccess(t("extension.uninstallSuccess"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setUninstallTarget(null);
      setCleanData(false);
    }
  };

  const handleToggle = async (ext: ExtInfo) => {
    try {
      if (ext.enabled) {
        await DisableExtension(ext.name);
        notifySuccess(t("extension.disableSuccess"));
      } else {
        await EnableExtension(ext.name);
        notifySuccess(t("extension.enableSuccess"));
      }
      loadExtensions();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  // Store install / update: the backend confirms, downloads, verifies and
  // installs; the store card shows the progress and any failure.
  const installFromStore = async (card: StoreCard): Promise<extstore_svc.InstallResult> => {
    const result = await InstallStoreExtension(card.name);
    if (!result.canceled && !result.error) {
      loadExtensions();
      notifySuccess(t("extension.installSuccess"));
    }
    return result;
  };

  const availableUpdates = useExtensionUpdates((u) => u.updates);
  const { installs: updateInstalls, install: updateFromStore } = useStoreInstalls(
    installFromStore,
    syncExtensionUpdates
  );

  // "Change mirror" on a failed store install: the Extension downloads setting
  // lives under the installed view.
  const revealExtensionMirror = () => {
    setView("installed");
    revealSettingRow(EXTENSION_MIRROR_SETTING_ID);
  };

  const openDetail = async (name: string) => {
    try {
      const detail = await GetExtensionDetail(name);
      if (detail) {
        setDetailTarget(detail as ExtInfo);
      }
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  // 别的设置页（命令审核的"在扩展详情里设置"）要求打开某个扩展的详情。
  const requestedDetail = useSettingsUiStore((st) => st.extensionDetail);
  useEffect(() => {
    if (!requestedDetail) return;
    useSettingsUiStore.getState().clearExtensionDetail();
    // setState 都在 await 之后，经 async 边界调用避免 effect 内同步 setState
    void (async () => {
      await openDetail(requestedDetail);
    })();
  }, [requestedDetail]);

  return (
    <div className="space-y-4">
      <Segmented<ExtensionView>
        aria-label={t("extension.title")}
        className="w-56"
        value={view}
        onChange={setView}
        options={[
          { value: "installed", label: t("extension.view.installed"), testid: "ext-view-installed" },
          { value: "store", label: t("extension.view.store"), testid: "ext-view-store" },
        ]}
      />

      {view === "store" ? (
        <ExtensionStore onInstall={installFromStore} onChangeMirror={revealExtensionMirror} />
      ) : (
        <>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-base">{t("extension.installed")}</CardTitle>
                <CardDescription>
                  {extensions.length > 0
                    ? `${extensions.length} ${t("extension.title").toLowerCase()}`
                    : t("extension.noExtensionsDesc")}
                </CardDescription>
              </div>
              <div className="flex gap-2">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" disabled={installing} className="gap-1">
                      <Plus className="h-3.5 w-3.5" />
                      {t("extension.install")}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => handleInstall(false)}>
                      <FileArchive className="h-4 w-4 mr-2" />
                      {t("extension.installFromZip")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleInstall(true)}>
                      <FolderOpen className="h-4 w-4 mr-2" />
                      {t("extension.installFromDir")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button variant="outline" size="sm" onClick={handleReload} disabled={reloading} className="gap-1">
                  <RefreshCw className={`h-3.5 w-3.5 ${reloading ? "animate-spin" : ""}`} />
                  {t("extension.reload")}
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <AsyncState
                status={load.status}
                error={load.error}
                onRetry={load.reload}
                empty={
                  extensions.length === 0 ? (
                    <>
                      <Puzzle className="h-8 w-8 opacity-50" />
                      <p className="text-sm">{t("extension.noExtensions")}</p>
                    </>
                  ) : undefined
                }
              >
                <div className="space-y-3">
                  {extensions.map((ext) => {
                    const update = availableUpdates[ext.name];
                    const updateInstall = updateInstalls[ext.name];
                    return (
                      <div key={ext.name} className="space-y-2 p-3 border rounded-lg">
                        <div className={`flex items-center justify-between ${!ext.enabled ? "opacity-60" : ""}`}>
                          <div className="flex items-center gap-3">
                            <div className="h-8 w-8 rounded bg-muted flex items-center justify-center">
                              <Puzzle className="h-4 w-4 text-muted-foreground" />
                            </div>
                            <div>
                              <div className="flex items-center gap-2">
                                <p className="font-medium text-sm">{ext.displayName || ext.name}</p>
                                {ext.loadError ? (
                                  <span className="text-xs px-1.5 py-0.5 rounded bg-destructive/10 text-destructive">
                                    {t(
                                      ext.loadError.kind === "incompatible"
                                        ? "extension.incompatible"
                                        : "extension.loadFailed"
                                    )}
                                  </span>
                                ) : (
                                  !ext.enabled && (
                                    <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                      {t("extension.disabled")}
                                    </span>
                                  )
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {ext.description && <span>{ext.description} · </span>}
                                {t("extension.version")} {ext.version}
                              </p>
                              {ext.loadError && (
                                <p className="text-xs text-destructive mt-0.5">{ext.loadError.message}</p>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            {update && (
                              <UpdateAction
                                card={update}
                                install={updateInstall}
                                onUpdate={() => void updateFromStore(update)}
                              />
                            )}
                            {!ext.loadError && (
                              <Switch
                                checked={ext.enabled}
                                onCheckedChange={() => handleToggle(ext)}
                                data-testid={`extension-toggle-${ext.name}`}
                              />
                            )}
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="sm" className="h-8 w-8 p-0">
                                  <MoreVertical className="h-4 w-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {!ext.loadError && (
                                  <DropdownMenuItem onClick={() => openDetail(ext.name)}>
                                    <Info className="h-4 w-4 mr-2" />
                                    {t("extension.detail")}
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem onClick={() => setUninstallTarget(ext)} className="text-destructive">
                                  <Trash2 className="h-4 w-4 mr-2" />
                                  {t("extension.uninstall")}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </div>
                        {update && updateInstall?.status === "failed" && (
                          <InstallFailed
                            error={updateInstall.error}
                            onRetry={() => void updateFromStore(update)}
                            onChangeMirror={revealExtensionMirror}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </AsyncState>
            </CardContent>
          </Card>

          <ExtensionMirrorSettings />
        </>
      )}

      {/* Uninstall Confirmation Dialog */}
      <AlertDialog
        open={!!uninstallTarget}
        onOpenChange={(open) => {
          if (!open) {
            setUninstallTarget(null);
            setCleanData(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("extension.uninstall")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("extension.uninstallConfirm", {
                name: uninstallTarget?.displayName || uninstallTarget?.name,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center gap-3 py-2">
            <Switch id="clean-data" checked={cleanData} onCheckedChange={setCleanData} />
            <div>
              <label htmlFor="clean-data" className="text-sm font-medium cursor-pointer">
                {t("extension.cleanData")}
              </label>
              <p className="text-xs text-muted-foreground">{t("extension.cleanDataDesc")}</p>
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("action.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleUninstall}>{t("extension.uninstall")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Detail Dialog */}
      <Dialog open={!!detailTarget} onOpenChange={(open) => !open && setDetailTarget(null)}>
        <DialogContent className="max-w-lg max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{detailTarget?.displayName || detailTarget?.name}</DialogTitle>
          </DialogHeader>
          {detailTarget && <ExtensionDetail ext={detailTarget} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** An installed extension's "update to x.y.z": the store update flow, with its progress in place of the button. */
function UpdateAction({ card, install, onUpdate }: { card: StoreCard; install?: CardInstall; onUpdate: () => void }) {
  const { t } = useTranslation();
  if (install?.status === "running") {
    return (
      <div className="flex items-center gap-2">
        <InstallProgress install={install} />
        <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden />
      </div>
    );
  }
  return (
    <Button size="sm" className="gap-1.5" onClick={onUpdate}>
      <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />
      {t("extension.store.updateTo", { version: card.version })}
    </Button>
  );
}

/** 审核器声明的一道题：id 与各语言名称（command_review_svc.Question）。 */
interface ReviewQuestion {
  id: string;
  names?: Record<string, string>;
}

/** 扩展提供的命令审核器的题目，取自审核器注册表（只有接入了的审核器才有）。 */
function useReviewQuestions(extName: string, isReviewer: boolean): ReviewQuestion[] {
  const [questions, setQuestions] = useState<ReviewQuestion[]>([]);
  useEffect(() => {
    if (!isReviewer) return;
    let cancelled = false;
    void (async () => {
      try {
        const st = await GetCommandReviewState();
        const found = st?.reviewers?.find((r) => r.name === extName);
        if (!cancelled) setQuestions((found?.questions as ReviewQuestion[] | undefined) ?? []);
      } catch (e) {
        toast.error(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [extName, isReviewer]);
  return questions;
}

function ExtensionDetail({ ext }: { ext: ExtInfo }) {
  const { t, i18n: i18nInstance } = useTranslation();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const manifest = ext.manifest as Record<string, any> | undefined;
  // 只给宿主用的工具（如审核器的审核工具）不是给人或 AI 用的，不列出。
  const tools: { name: string; hostOnly?: boolean; i18n?: { description?: string } }[] = (
    (manifest?.tools as { name: string; hostOnly?: boolean; i18n?: { description?: string } }[] | undefined) || []
  ).filter((tool) => !tool.hostOnly);
  const policyGroups: { id: string; i18n?: { name?: string }; policy?: Record<string, string[]> }[] =
    manifest?.policies?.groups || [];
  const pages: { id: string; i18n?: { name?: string }; slot?: string }[] = manifest?.frontend?.pages || [];
  const credentialsRead = ext.manifest?.permissions?.credentials === "read";
  const aiPermission = ext.manifest?.permissions?.ai === true;
  const commandReviewer = ext.manifest?.contributes?.commandReviewer === true;
  const reviewQuestions = useReviewQuestions(ext.name, commandReviewer);
  // 纯审核扩展没有对外的工具、策略组和页面：只显示这个扩展真有的东西。
  const pureReviewer = commandReviewer && tools.length === 0 && policyGroups.length === 0 && pages.length === 0;

  return (
    <div className="space-y-4">
      {credentialsRead && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/15 p-3 text-sm text-warning"
        >
          <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{t("extension.credentialsReadWarning")}</span>
        </div>
      )}
      {aiPermission && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/15 p-3 text-sm text-warning"
        >
          <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{t("extension.aiWarning")}</span>
        </div>
      )}
      {commandReviewer && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/15 p-3 text-sm text-warning"
        >
          <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{t("extension.commandReviewWarning")}</span>
        </div>
      )}

      {/* Basic Info */}
      <div className="space-y-1 text-sm">
        <p>
          <span className="text-muted-foreground">{t("extension.version")}:</span> {ext.version}
        </p>
        {ext.description && <p className="text-muted-foreground">{ext.description}</p>}
      </div>

      <ExtensionSettingsForm extName={ext.name} reviewer={commandReviewer} />

      {reviewQuestions.length > 0 && (
        <>
          <Separator />
          <div>
            <h4 className="text-sm font-medium mb-2">{t("extension.reviewQuestions")}</h4>
            <ul data-testid="extension-review-questions" className="space-y-1">
              {reviewQuestions.map((q) => (
                <li key={q.id} className="text-xs p-2 rounded bg-muted/50">
                  {localizedName(q.names, i18nInstance.language) ?? q.id}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      {!pureReviewer && (
        <>
          <Separator />

          {/* Tools */}
          <div>
            <h4 className="text-sm font-medium mb-2">{t("extension.tools")}</h4>
            {tools.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("extension.noTools")}</p>
            ) : (
              <div className="space-y-1">
                {tools.map((tool) => (
                  <div key={tool.name} className="flex justify-between text-xs p-2 rounded bg-muted/50">
                    <span className="font-mono">{tool.name}</span>
                    <span className="text-muted-foreground ml-2 text-right">{tool.i18n?.description || ""}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <Separator />

          {/* Policy Groups */}
          <div>
            <h4 className="text-sm font-medium mb-2">{t("extension.policies")}</h4>
            {policyGroups.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("extension.noPolicies")}</p>
            ) : (
              <div className="space-y-1">
                {policyGroups.map((pg) => (
                  <div key={pg.id} className="text-xs p-2 rounded bg-muted/50">
                    <span className="font-medium">{pg.i18n?.name || pg.id}</span>
                    {pg.policy && (
                      <div className="mt-1 text-muted-foreground">
                        {pg.policy.allow_list && <span>Allow: {pg.policy.allow_list.join(", ")}</span>}
                        {pg.policy.deny_list && <span className="ml-2">Deny: {pg.policy.deny_list.join(", ")}</span>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <Separator />

          {/* Pages */}
          <div>
            <h4 className="text-sm font-medium mb-2">{t("extension.pages")}</h4>
            {pages.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("extension.noPages")}</p>
            ) : (
              <div className="space-y-1">
                {pages.map((page) => (
                  <div key={page.id} className="flex justify-between text-xs p-2 rounded bg-muted/50">
                    <span>{page.i18n?.name || page.id}</span>
                    <span className="text-muted-foreground font-mono">{page.slot}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
