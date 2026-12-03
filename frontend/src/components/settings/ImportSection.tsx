import { useCallback, useEffect, useRef, useState, type CSSProperties, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  AlertCircle,
  CheckCircle2,
  CircleHelp,
  Download,
  FileSpreadsheet,
  FileUp,
  FolderOpen,
  Import,
  Loader2,
  Monitor,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@opskat/ui";
import { AsyncState, type AsyncStatus } from "@/components/common/AsyncState";
import { ImportDialog } from "@/components/settings/ImportDialog";
import {
  DetectImportSource,
  DownloadImportTemplate,
  ListImportSources,
  PreviewImport,
  PreviewImportPaths,
} from "../../../wailsjs/go/system/System";
import { registerFileDropTarget } from "@/components/terminal/terminalFileDropCoordinator";
import { import_svc } from "../../../wailsjs/go/models";
import { getAssetType } from "@/lib/assetTypes";
import { notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";

interface SourceMeta {
  icon: LucideIcon;
  nameKey: string;
  descKey: string;
  hintKey?: string;
}

const KNOWN_SOURCE_META: Record<string, SourceMeta> = {
  ssh_config: {
    icon: Terminal,
    nameKey: "import.sources.ssh_config.name",
    descKey: "import.sources.ssh_config.desc",
  },
  tabby: {
    icon: Terminal,
    nameKey: "import.sources.tabby.name",
    descKey: "import.sources.tabby.desc",
  },
  windterm: {
    icon: Terminal,
    nameKey: "import.sources.windterm.name",
    descKey: "import.sources.windterm.desc",
    hintKey: "import.sources.windterm.hint",
  },
  rdp_file: {
    icon: Monitor,
    nameKey: "import.sources.rdp_file.name",
    descKey: "import.sources.rdp_file.desc",
  },
  rdp_excel: {
    icon: FileSpreadsheet,
    nameKey: "import.sources.rdp_excel.name",
    descKey: "import.sources.rdp_excel.desc",
  },
};

type BusyAction =
  | { kind: "drop" }
  | { kind: "preview"; sourceId: string; useDetected: boolean }
  | { kind: "template"; sourceId: string }
  | null;

function resolveSourceIcon(desc: import_svc.ImporterDescriptor): LucideIcon {
  const known = KNOWN_SOURCE_META[desc.id];
  if (known) return known.icon;
  const assetType = (desc.assetType || "").toLowerCase();
  if (assetType === "ssh") return Terminal;
  if (assetType === "rdp") return Monitor;
  const registered = getAssetType(assetType);
  if (registered?.icon) return registered.icon as LucideIcon;
  return Import;
}

export function ImportSection() {
  const { t } = useTranslation();

  const [sources, setSources] = useState<import_svc.ImporterDescriptor[]>([]);
  const [sourcesLoad, setSourcesLoad] = useState<{ status: AsyncStatus; error: string | null }>({
    status: "loading",
    error: null,
  });
  const [detectedPaths, setDetectedPaths] = useState<Record<string, string[]>>({});
  const [detectErrors, setDetectErrors] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<BusyAction>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [envelope, setEnvelope] = useState<import_svc.PreviewEnvelope | null>(null);
  const [dialogTitle, setDialogTitle] = useState("");
  const [dialogSourceDesc, setDialogSourceDesc] = useState<import_svc.ImporterDescriptor | null>(null);

  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const [nativeDragOver, setNativeDragOver] = useState(false);
  const [browserDragOver, setBrowserDragOver] = useState(false);
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = busyAction !== null;
  }, [busyAction]);

  const resolveSourceTitle = useCallback(
    (sourceId: string) => {
      const meta = KNOWN_SOURCE_META[sourceId];
      return meta ? t(meta.nameKey) : sourceId;
    },
    [t]
  );

  const loadSources = useCallback(async () => {
    try {
      const list = (await ListImportSources()) || [];
      setSources(list);
      setSourcesLoad({ status: "ready", error: null });

      // 单个来源检测失败不影响其它来源，也不当作「未检测到」：在该来源卡片上标出失败原因。
      const results = await Promise.all(
        list
          .filter((d) => d.canDetect)
          .map(async (desc): Promise<{ id: string; paths: string[] } | { id: string; error: string }> => {
            try {
              return { id: desc.id, paths: (await DetectImportSource(desc.id)) || [] };
            } catch (e: unknown) {
              return { id: desc.id, error: errorMessage(e) };
            }
          })
      );
      const nextPaths: Record<string, string[]> = {};
      const nextErrors: Record<string, string> = {};
      for (const r of results) {
        if ("error" in r) nextErrors[r.id] = r.error;
        else nextPaths[r.id] = r.paths;
      }
      setDetectedPaths(nextPaths);
      setDetectErrors(nextErrors);
    } catch (e: unknown) {
      setSourcesLoad({ status: "error", error: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await loadSources();
    })();
  }, [loadSources]);

  const retryLoadSources = () => {
    setSourcesLoad({ status: "loading", error: null });
    void loadSources();
  };

  const openWizard = useCallback(
    (env: import_svc.PreviewEnvelope, sourceList: import_svc.ImporterDescriptor[]) => {
      const desc = sourceList.find((s) => s.id === env.sourceId) ?? null;
      setEnvelope(env);
      setDialogSourceDesc(desc);
      setDialogTitle(resolveSourceTitle(env.sourceId));
      setDialogOpen(true);
    },
    [resolveSourceTitle]
  );

  const handleDropPaths = useCallback(
    async (paths: string[]) => {
      const cleaned = paths.filter(Boolean);
      if (cleaned.length === 0 || busyRef.current) return;
      setBusyAction({ kind: "drop" });
      try {
        const env = await PreviewImportPaths("", cleaned);
        if (env?.preview) {
          openWizard(env, sources);
        }
      } catch (e: unknown) {
        toast.error(errorMessage(e));
      } finally {
        setBusyAction(null);
      }
    },
    [openWizard, sources]
  );

  // Wails 只有一个全局拖放回调，经协调器按坐标分发；打开导入向导期间注销，避免误触发覆盖会话。
  useEffect(() => {
    if (dialogOpen) return;
    return registerFileDropTarget({
      getRect: () => dropZoneRef.current?.getBoundingClientRect() ?? null,
      onDrop: (paths) => {
        setNativeDragOver(false);
        void handleDropPaths(paths);
      },
    });
  }, [dialogOpen, handleDropPaths]);

  useEffect(() => {
    const el = dropZoneRef.current;
    if (!el || dialogOpen) return;
    const observer = new MutationObserver(() => {
      setNativeDragOver(el.classList.contains("wails-drop-target-active"));
    });
    observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [dialogOpen]);

  const handlePreviewSource = async (desc: import_svc.ImporterDescriptor, useDetected: boolean) => {
    if (busyAction !== null) return;
    setBusyAction({ kind: "preview", sourceId: desc.id, useDetected });
    try {
      const env = await PreviewImport(desc.id, useDetected);
      if (env?.preview) {
        openWizard(env, sources);
      }
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadTemplate = async (desc: import_svc.ImporterDescriptor) => {
    if (busyAction !== null) return;
    setBusyAction({ kind: "template", sourceId: desc.id });
    try {
      const path = await DownloadImportTemplate(desc.id);
      if (path) {
        notifySuccess(t("import.rdpExcelTemplateSaved", { path }));
      }
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleBrowserDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setBrowserDragOver(false);
  };

  const isBusy = busyAction !== null;
  const isDragOver = nativeDragOver || browserDragOver;
  const isDropParsing = busyAction?.kind === "drop";

  return (
    <>
      <Card data-testid="import-section-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Import className="h-4 w-4" aria-hidden />
            {t("import.panelTitle")}
          </CardTitle>
          <CardDescription>{t("import.panelDesc")}</CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Top Wails drag-and-drop dropzone */}
          <div
            ref={dropZoneRef}
            data-testid="import-dropzone"
            style={{ "--wails-drop-target": "drop" } as CSSProperties}
            onDragEnter={(event) => {
              event.preventDefault();
              setBrowserDragOver(true);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setBrowserDragOver(true);
            }}
            onDragLeave={() => setBrowserDragOver(false)}
            onDrop={handleBrowserDrop}
            className={cn(
              "flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/30 px-4 py-5 text-center transition-colors",
              isDragOver && "border-primary bg-primary/5"
            )}
          >
            {isDropParsing ? (
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden />
                <span>{t("import.parsing")}</span>
              </div>
            ) : (
              <>
                <FileUp className={cn("h-5 w-5", isDragOver ? "text-primary" : "text-muted-foreground")} aria-hidden />
                <p className="text-sm font-medium text-foreground">
                  {isDragOver ? t("import.dropActive") : t("import.dropTitle")}
                </p>
                <p className="text-xs text-muted-foreground">{t("import.dropDesc")}</p>
              </>
            )}
          </div>

          {/* Registry-driven compact source grid */}
          <AsyncState
            status={sourcesLoad.status}
            error={sourcesLoad.error}
            onRetry={retryLoadSources}
            empty={sources.length === 0 ? t("import.emptySources") : undefined}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {sources.map((desc) => {
                const Icon = resolveSourceIcon(desc);
                const meta = KNOWN_SOURCE_META[desc.id];
                const name = meta ? t(meta.nameKey) : desc.id;
                const description = meta ? t(meta.descKey) : desc.extensions.join(", ");
                const detected = desc.canDetect ? (detectedPaths[desc.id] ?? []) : [];
                const hasDetected = detected.length > 0;
                const detectError = detectErrors[desc.id];
                const assetBadge = (desc.assetType || "").toUpperCase();

                const isDetectedLoading =
                  busyAction?.kind === "preview" && busyAction.sourceId === desc.id && busyAction.useDetected;
                const isManualLoading =
                  busyAction?.kind === "preview" && busyAction.sourceId === desc.id && !busyAction.useDetected;
                const isTemplateLoading = busyAction?.kind === "template" && busyAction.sourceId === desc.id;

                return (
                  <div
                    key={desc.id}
                    data-testid={`import-source-${desc.id}`}
                    className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-3.5"
                  >
                    <div className="space-y-2">
                      <div className="flex items-start gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                          <Icon className="h-4 w-4" aria-hidden />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">{name}</span>
                            {meta?.hintKey && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <button
                                    type="button"
                                    aria-label={t("import.sourceHelp", { name })}
                                    className="inline-flex h-5 w-5 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
                                  >
                                    <CircleHelp className="h-3.5 w-3.5" aria-hidden />
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent className="max-w-72 text-xs">{t(meta.hintKey)}</TooltipContent>
                              </Tooltip>
                            )}
                            {assetBadge && (
                              <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                                {assetBadge}
                              </span>
                            )}
                            {desc.multiFile && (
                              <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                {t("import.capability.multiFile")}
                              </span>
                            )}
                            {desc.needsSecret && (
                              <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                {t("import.capability.vault")}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
                        </div>
                      </div>

                      {hasDetected && (
                        <div
                          className="inline-flex max-w-full items-center gap-1 rounded-sm bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success"
                          title={detected.join(", ")}
                          data-testid={`import-detected-${desc.id}`}
                        >
                          <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden />
                          <span className="truncate">{t("import.detectedLocal")}</span>
                        </div>
                      )}
                      {detectError !== undefined && (
                        <div
                          className="inline-flex max-w-full items-center gap-1 rounded-sm bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive"
                          title={detectError}
                          data-testid={`import-detect-error-${desc.id}`}
                        >
                          <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
                          <span className="truncate">{t("import.detectFailed")}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {hasDetected ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handlePreviewSource(desc, true)}
                            className="gap-1.5"
                            data-testid={`import-detected-btn-${desc.id}`}
                          >
                            {isDetectedLoading ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                            ) : (
                              <Import className="h-3.5 w-3.5" aria-hidden />
                            )}
                            {isDetectedLoading ? t("import.parsing") : t("import.importDetected")}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handlePreviewSource(desc, false)}
                            className="gap-1.5"
                            data-testid={`import-manual-btn-${desc.id}`}
                          >
                            {isManualLoading ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                            ) : (
                              <FolderOpen className="h-3.5 w-3.5" aria-hidden />
                            )}
                            {isManualLoading ? t("import.parsing") : t("import.chooseOtherFile")}
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handlePreviewSource(desc, false)}
                          className="gap-1.5"
                          data-testid={`import-manual-btn-${desc.id}`}
                        >
                          {isManualLoading ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          ) : (
                            <Import className="h-3.5 w-3.5" aria-hidden />
                          )}
                          {isManualLoading ? t("import.parsing") : t("import.chooseFile")}
                        </Button>
                      )}

                      {desc.hasTemplate && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleDownloadTemplate(desc)}
                          className="gap-1.5"
                          data-testid={`import-template-btn-${desc.id}`}
                        >
                          {isTemplateLoading ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          ) : (
                            <Download className="h-3.5 w-3.5" aria-hidden />
                          )}
                          {isTemplateLoading ? t("import.savingTemplate") : t("import.rdpExcelTemplate")}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </AsyncState>
        </CardContent>
      </Card>

      <ImportDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          setDialogOpen(next);
          if (!next) setEnvelope(null);
        }}
        envelope={envelope}
        sourceDescriptor={dialogSourceDesc}
        title={dialogTitle}
      />
    </>
  );
}
