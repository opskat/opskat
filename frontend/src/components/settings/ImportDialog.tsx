import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  AlertTriangle,
  Cable,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Folder,
  Import,
  KeyRound,
  Loader2,
  Lock,
  Monitor,
  Search,
  Server,
  Terminal,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ScrollArea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@opskat/ui";
import { SecretInput } from "@/components/SecretInput";
import { GroupSelect } from "@/components/asset/GroupSelect";
import { Segmented, type SegmentedOption } from "@/components/asset/fields";
import { CancelImportSession, ExecuteImport } from "../../../wailsjs/go/system/System";
import { import_svc, system } from "../../../wailsjs/go/models";
import { useAssetStore } from "@/stores/assetStore";
import { getAssetType } from "@/lib/assetTypes";
import { errorMessage } from "@/lib/errorMessage";
import { pinyinMatch } from "@/lib/pinyin";

export type ConflictPolicy = "skip" | "overwrite" | "duplicate";

export interface ImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelope: import_svc.PreviewEnvelope | null;
  sourceDescriptor?: import_svc.ImporterDescriptor | null;
  title: string;
}

const UNGROUPED_ID = "__ungrouped__";

function isItemSelectable(item: import_svc.PreviewItem, policy: ConflictPolicy): boolean {
  if (item.reason) return false;
  if (item.exists && policy === "skip") return false;
  return true;
}

function getImportItemIcon(assetType?: string): LucideIcon {
  const normalized = (assetType || "").toLowerCase();
  if (normalized === "ssh") return Terminal;
  if (normalized === "rdp") return Monitor;
  const registered = getAssetType(normalized);
  if (registered?.icon) return registered.icon as LucideIcon;
  return Server;
}

function formatEndpoint(item: import_svc.PreviewItem): string {
  const hostPort = item.port ? `${item.host}:${item.port}` : item.host;
  return item.username ? `${item.username}@${hostPort}` : hostPort;
}

function resolveAuthKind(item: import_svc.PreviewItem): "password" | "key" | "agent" | null {
  const auth = (item.authType || "").toLowerCase();
  if (auth === "agent" || auth === "ssh_agent") return "agent";
  if (auth === "key" || auth === "private_key" || auth === "publickey") return "key";
  if (auth === "password" || item.hasPassword) return "password";
  return null;
}

function buildDefaultSelection(preview: import_svc.PreviewResult): Set<number> {
  const next = new Set<number>();
  for (const item of preview.items || []) {
    if (isItemSelectable(item, "skip")) {
      next.add(item.index);
    }
  }
  return next;
}

function buildDefaultExpandedGroups(preview: import_svc.PreviewResult): Set<string> {
  return new Set([UNGROUPED_ID, ...(preview.groups || []).map((g) => g.id)]);
}

export function ImportDialog({ open, onOpenChange, envelope, sourceDescriptor, title }: ImportDialogProps) {
  const { t } = useTranslation();
  const refreshAssets = useAssetStore((s) => s.refresh);

  const preview = envelope?.preview ?? null;

  const [selected, setSelected] = useState<Set<number>>(() => (preview ? buildDefaultSelection(preview) : new Set()));
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() =>
    preview ? buildDefaultExpandedGroups(preview) : new Set([UNGROUPED_ID])
  );
  const [search, setSearch] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [conflictPolicy, setConflictPolicy] = useState<ConflictPolicy>("skip");
  const [targetGroupId, setTargetGroupId] = useState(0);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<import_svc.ImportResult | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);

  // 记录已消费（成功执行或已取消）的会话 ID，避免重复调用 CancelImportSession。
  const settledSessionRef = useRef<string | null>(null);

  // 当 open / envelope 变化时彻底重置全部向导状态，避免上次导入的结果残留。
  const [prevSync, setPrevSync] = useState<{ open: boolean; envelope: import_svc.PreviewEnvelope | null }>({
    open,
    envelope,
  });
  if (open !== prevSync.open || envelope !== prevSync.envelope) {
    setPrevSync({ open, envelope });
    setImportResult(null);
    setDetailsOpen(false);
    setSearch("");
    setPassphrase("");
    setConflictPolicy("skip");
    setTargetGroupId(0);
    if (envelope?.preview) {
      setSelected(buildDefaultSelection(envelope.preview));
      setExpandedGroups(buildDefaultExpandedGroups(envelope.preview));
    } else {
      setSelected(new Set());
      setExpandedGroups(new Set([UNGROUPED_ID]));
    }
  }

  const allItems = useMemo(() => preview?.items ?? [], [preview]);
  const previewGroups = useMemo(() => preview?.groups ?? [], [preview]);

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of previewGroups) {
      map.set(g.id, g.name);
    }
    for (const item of allItems) {
      if (item.groupId && item.groupName && !map.has(item.groupId)) {
        map.set(item.groupId, item.groupName);
      }
    }
    return map;
  }, [previewGroups, allItems]);

  const summaryCounts = useMemo(() => {
    let newCount = 0;
    let conflictCount = 0;
    let warningCount = 0;
    let invalidCount = 0;
    for (const item of allItems) {
      if (item.warning) warningCount++;
      if (item.reason) {
        invalidCount++;
      } else if (item.exists) {
        conflictCount++;
      } else {
        newCount++;
      }
    }
    return { newCount, conflictCount, warningCount, invalidCount };
  }, [allItems]);

  const filteredItems = useMemo(() => {
    const q = search.trim();
    if (!q) return allItems;
    return allItems.filter((item) => {
      const resolvedGroup = item.groupName || (item.groupId ? groupNameMap.get(item.groupId) || item.groupId : "");
      return (
        pinyinMatch(item.name || "", q) ||
        pinyinMatch(item.host || "", q) ||
        pinyinMatch(item.username || "", q) ||
        pinyinMatch(resolvedGroup, q)
      );
    });
  }, [allItems, search, groupNameMap]);

  const { groupOrder, groupedItems } = useMemo(() => {
    const map = new Map<string, import_svc.PreviewItem[]>();
    for (const item of filteredItems) {
      const gid = item.groupId || UNGROUPED_ID;
      const list = map.get(gid);
      if (list) list.push(item);
      else map.set(gid, [item]);
    }
    const order: string[] = [];
    const seen = new Set<string>();
    for (const g of previewGroups) {
      if (map.has(g.id)) {
        order.push(g.id);
        seen.add(g.id);
      }
    }
    for (const gid of map.keys()) {
      if (gid !== UNGROUPED_ID && !seen.has(gid)) {
        order.push(gid);
      }
    }
    if (map.has(UNGROUPED_ID)) {
      order.push(UNGROUPED_ID);
    }
    return { groupOrder: order, groupedItems: map };
  }, [filteredItems, previewGroups]);

  const needsVaultPassphrase = Boolean(preview?.hasVault || sourceDescriptor?.needsSecret);

  const policyOptions: SegmentedOption<ConflictPolicy>[] = useMemo(
    () => [
      { value: "skip", label: t("import.policySkip"), testid: "import-policy-skip" },
      { value: "overwrite", label: t("import.policyOverwrite"), testid: "import-policy-overwrite" },
      { value: "duplicate", label: t("import.policyDuplicate"), testid: "import-policy-duplicate" },
    ],
    [t]
  );

  const handleConflictPolicyChange = (nextPolicy: ConflictPolicy) => {
    setConflictPolicy(nextPolicy);
    if (nextPolicy === "skip") {
      setSelected((prev) => {
        const next = new Set(prev);
        for (const item of allItems) {
          if (item.exists) next.delete(item.index);
        }
        return next;
      });
    }
  };

  const toggleItem = (item: import_svc.PreviewItem) => {
    if (!isItemSelectable(item, conflictPolicy)) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(item.index)) next.delete(item.index);
      else next.add(item.index);
      return next;
    });
  };

  const toggleGroup = (gid: string) => {
    const selectable = (groupedItems.get(gid) || []).filter((item) => isItemSelectable(item, conflictPolicy));
    if (selectable.length === 0) return;
    setSelected((prev) => {
      const allChecked = selectable.every((item) => prev.has(item.index));
      const next = new Set(prev);
      for (const item of selectable) {
        if (allChecked) next.delete(item.index);
        else next.add(item.index);
      }
      return next;
    });
  };

  const toggleExpand = (gid: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(gid)) next.delete(gid);
      else next.add(gid);
      return next;
    });
  };

  const selectAll = () => {
    setSelected(new Set(allItems.filter((item) => isItemSelectable(item, conflictPolicy)).map((item) => item.index)));
  };

  const selectNone = () => {
    setSelected(new Set());
  };

  const selectConflicts = () => {
    if (conflictPolicy === "skip") return;
    setSelected((prev) => {
      const next = new Set(prev);
      for (const item of allItems) {
        if (item.exists && !item.reason) {
          next.add(item.index);
        }
      }
      return next;
    });
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (importing) return;
      const sessionId = envelope?.sessionId;
      if (sessionId && !importResult && settledSessionRef.current !== sessionId) {
        settledSessionRef.current = sessionId;
        CancelImportSession(sessionId).catch(() => {});
      }
      setImportResult(null);
    }
    onOpenChange(nextOpen);
  };

  const handleExecuteImport = async () => {
    if (!envelope || selected.size === 0 || importing) return;
    setImporting(true);
    try {
      const req = new system.ImportExecuteRequest({
        sessionId: envelope.sessionId,
        selectedIndexes: Array.from(selected),
        passphrase,
        conflictPolicy,
        targetGroupId,
      });
      const result = await ExecuteImport(req);
      settledSessionRef.current = envelope.sessionId;
      await refreshAssets();
      setImportResult(result);
      setDetailsOpen(result.skipped > 0 || result.failed > 0);
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setImporting(false);
    }
  };

  if (!preview) return null;

  const isResultStep = importResult !== null;
  const resultEntries: Array<{ name: string; status: string; reason?: string }> =
    importResult?.items && importResult.items.length > 0 ? importResult.items : (importResult?.errors ?? []);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="lg"
        showCloseButton={!importing}
        className="flex max-h-[85vh] flex-col overflow-hidden"
        onEscapeKeyDown={(e) => {
          if (importing) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (importing) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (importing) e.preventDefault();
        }}
        data-testid="import-wizard-dialog"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Import className="h-4 w-4 shrink-0" aria-hidden />
            <span>{isResultStep ? t("import.resultTitle") : title}</span>
          </DialogTitle>
        </DialogHeader>

        {isResultStep ? (
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden" data-testid="import-result-step">
            <div
              className={cn(
                "flex items-center gap-2 rounded-lg border px-3 py-2.5 text-xs",
                importResult.failed > 0 || importResult.skipped > 0
                  ? "border-warning/30 bg-warning/10 text-foreground"
                  : "border-success/30 bg-success/10 text-foreground"
              )}
            >
              {importResult.failed > 0 || importResult.skipped > 0 ? (
                <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden />
              )}
              <span>
                {importResult.failed > 0 || importResult.skipped > 0
                  ? t("import.resultPartialBanner")
                  : t("import.resultSuccessBanner")}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-lg border border-border bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{t("import.resultImported")}</div>
                <div className="mt-1 text-xl font-semibold text-success" data-testid="import-result-success">
                  {importResult.success}
                </div>
              </div>
              <div className="rounded-lg border border-border bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{t("import.resultSkipped")}</div>
                <div className="mt-1 text-xl font-semibold text-warning" data-testid="import-result-skipped">
                  {importResult.skipped}
                </div>
              </div>
              <div className="rounded-lg border border-border bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{t("import.resultFailed")}</div>
                <div className="mt-1 text-xl font-semibold text-destructive" data-testid="import-result-failed">
                  {importResult.failed}
                </div>
              </div>
            </div>

            {resultEntries.length > 0 && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
                <button
                  type="button"
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen((v) => !v)}
                  className="flex shrink-0 items-center gap-1.5 px-3 py-2 text-xs font-medium text-foreground hover:bg-muted/50 outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
                  data-testid="import-result-details-toggle"
                >
                  {detailsOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                  )}
                  <span>{t("import.resultDetails", { count: resultEntries.length })}</span>
                </button>
                {detailsOpen && (
                  <ScrollArea className="min-h-0 flex-1 border-t border-border">
                    <div className="space-y-0.5 p-2">
                      {resultEntries.map((entry, idx) => (
                        <div
                          key={`${entry.name}-${idx}`}
                          className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/50"
                        >
                          {entry.status === "imported" ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden />
                          ) : entry.status === "skipped" ? (
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden />
                          )}
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={entry.name}>
                            {entry.name}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-medium",
                              entry.status === "imported" && "bg-success/15 text-success",
                              entry.status === "skipped" && "bg-warning/15 text-warning",
                              entry.status !== "imported" &&
                                entry.status !== "skipped" &&
                                "bg-destructive/15 text-destructive"
                            )}
                          >
                            {entry.status === "imported"
                              ? t("import.resultImported")
                              : entry.status === "skipped"
                                ? t("import.resultSkipped")
                                : t("import.resultFailed")}
                          </span>
                          {entry.reason && (
                            <span
                              className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground"
                              title={entry.reason}
                            >
                              {entry.reason}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden" data-testid="import-preview-step">
            {/* Tabby Vault passphrase */}
            {needsVaultPassphrase && (
              <div className="shrink-0 space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
                  <Label htmlFor="import-vault-passphrase" className="text-xs font-medium">
                    {t("import.vaultPassphraseLabel")}
                  </Label>
                </div>
                <SecretInput
                  id="import-vault-passphrase"
                  wrapperClassName="w-full"
                  placeholder={t("import.vaultPassphrase")}
                  value={passphrase}
                  disabled={importing}
                  onChange={(e) => setPassphrase(e.target.value)}
                />
                <p className="text-[11px] text-muted-foreground">{t("import.vaultPassphraseHint")}</p>
              </div>
            )}

            {/* Top summary bar + search + selection actions */}
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center rounded-sm bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
                  {t("import.summaryNew", { count: summaryCounts.newCount })}
                </span>
                <span className="inline-flex items-center rounded-sm bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
                  {t("import.summaryConflict", { count: summaryCounts.conflictCount })}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center rounded-sm px-2 py-0.5 text-[11px] font-medium",
                    summaryCounts.warningCount > 0 ? "bg-warning/15 text-warning" : "bg-muted text-muted-foreground"
                  )}
                >
                  {t("import.summaryWarning", { count: summaryCounts.warningCount })}
                </span>
                {summaryCounts.invalidCount > 0 && (
                  <span className="inline-flex items-center rounded-sm bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive">
                    {t("import.summaryInvalid", { count: summaryCounts.invalidCount })}
                  </span>
                )}
              </div>

              <div className="relative ml-auto min-w-52 flex-1 sm:max-w-72">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("import.searchPlaceholder")}
                  className="h-8 pl-8 text-xs"
                  disabled={importing}
                  data-testid="import-preview-search"
                />
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                {t("import.selectedCount", {
                  selected: selected.size,
                  total: allItems.length,
                })}
              </span>
              <div className="ml-auto flex items-center gap-2">
                {summaryCounts.conflictCount > 0 && conflictPolicy !== "skip" && (
                  <button
                    type="button"
                    disabled={importing}
                    onClick={selectConflicts}
                    className="rounded-sm px-1 text-xs text-primary hover:underline outline-none focus-visible:ring-1 focus-visible:ring-ring/45 disabled:opacity-50"
                  >
                    {t("import.selectConflicts")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={importing || allItems.length === 0}
                  onClick={selectAll}
                  className="rounded-sm px-1 text-xs hover:text-foreground underline outline-none focus-visible:ring-1 focus-visible:ring-ring/45 disabled:opacity-50"
                >
                  {t("import.selectAll")}
                </button>
                <button
                  type="button"
                  disabled={importing || selected.size === 0}
                  onClick={selectNone}
                  className="rounded-sm px-1 text-xs hover:text-foreground underline outline-none focus-visible:ring-1 focus-visible:ring-ring/45 disabled:opacity-50"
                >
                  {t("import.selectNone")}
                </button>
              </div>
            </div>

            {/* Preview tree list */}
            {allItems.length === 0 ? (
              <div
                className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border p-6 text-center text-muted-foreground"
                data-testid="import-preview-empty"
              >
                <Import className="h-6 w-6 opacity-50" aria-hidden />
                <p className="text-sm">{t("import.emptyItems")}</p>
              </div>
            ) : filteredItems.length === 0 ? (
              <div
                className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border p-6 text-center text-muted-foreground"
                data-testid="import-preview-empty-search"
              >
                <Search className="h-5 w-5 opacity-50" aria-hidden />
                <p className="text-xs">{t("import.emptySearch")}</p>
                <Button type="button" variant="outline" size="xs" onClick={() => setSearch("")}>
                  {t("import.clearSearch")}
                </Button>
              </div>
            ) : (
              <ScrollArea className="min-h-44 flex-1 rounded-lg border border-border">
                <div className="space-y-1 p-2">
                  {groupOrder.map((gid) => {
                    const items = groupedItems.get(gid) || [];
                    if (items.length === 0) return null;
                    const groupName = gid === UNGROUPED_ID ? t("asset.ungrouped") : groupNameMap.get(gid) || gid;
                    const expanded = expandedGroups.has(gid);
                    const selectable = items.filter((item) => isItemSelectable(item, conflictPolicy));
                    const allChecked = selectable.length > 0 && selectable.every((item) => selected.has(item.index));
                    const someChecked = !allChecked && selectable.some((item) => selected.has(item.index));
                    const groupCheckState: boolean | "indeterminate" = allChecked
                      ? true
                      : someChecked
                        ? "indeterminate"
                        : false;

                    return (
                      <div key={gid}>
                        <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium hover:bg-muted/60">
                          <Checkbox
                            checked={groupCheckState}
                            disabled={selectable.length === 0 || importing}
                            onCheckedChange={() => toggleGroup(gid)}
                            aria-label={groupName}
                          />
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleExpand(gid)}
                            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
                          >
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                            )}
                            <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                            <span className="min-w-0 truncate text-foreground" title={groupName}>
                              {groupName}
                            </span>
                            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{items.length}</span>
                          </button>
                        </div>

                        {expanded && (
                          <div className="space-y-0.5 pl-6">
                            {items.map((item) => {
                              const selectableItem = isItemSelectable(item, conflictPolicy);
                              const checked = selected.has(item.index);
                              const ItemIcon = getImportItemIcon(item.assetType || sourceDescriptor?.assetType);
                              const authKind = resolveAuthKind(item);
                              const endpoint = formatEndpoint(item);
                              const rowId = `import-item-${item.index}`;

                              return (
                                <div
                                  key={item.index}
                                  className={cn(
                                    "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/50",
                                    !selectableItem && "opacity-60"
                                  )}
                                >
                                  <Checkbox
                                    id={rowId}
                                    checked={checked}
                                    disabled={!selectableItem || importing}
                                    onCheckedChange={() => toggleItem(item)}
                                    aria-label={item.name}
                                  />
                                  <label
                                    htmlFor={rowId}
                                    className={cn(
                                      "flex min-w-0 flex-1 items-center gap-2",
                                      selectableItem && !importing ? "cursor-pointer" : "cursor-not-allowed"
                                    )}
                                  >
                                    <ItemIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                                    <span className="min-w-0 truncate text-sm text-foreground" title={item.name}>
                                      {item.name}
                                    </span>
                                    {item.reason ? (
                                      <span
                                        className="ml-auto max-w-[45%] shrink-0 truncate text-xs text-destructive"
                                        title={item.reason}
                                      >
                                        {item.reason}
                                      </span>
                                    ) : (
                                      <span
                                        className="ml-auto max-w-[40%] shrink-0 truncate font-mono text-xs text-muted-foreground"
                                        title={endpoint}
                                      >
                                        {endpoint}
                                      </span>
                                    )}
                                  </label>

                                  {authKind && !item.reason && (
                                    <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                      {authKind === "password" && <Lock className="h-3 w-3" aria-hidden />}
                                      {authKind === "key" && <KeyRound className="h-3 w-3" aria-hidden />}
                                      {authKind === "agent" && <Cable className="h-3 w-3" aria-hidden />}
                                      <span>{t(`import.auth.${authKind}`)}</span>
                                    </span>
                                  )}

                                  {item.warning && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <button
                                          type="button"
                                          aria-label={item.warning}
                                          className="inline-flex shrink-0 items-center justify-center rounded-sm bg-warning/15 p-1 text-warning outline-none focus-visible:ring-1 focus-visible:ring-ring/45"
                                        >
                                          <AlertTriangle className="h-3 w-3" aria-hidden />
                                        </button>
                                      </TooltipTrigger>
                                      <TooltipContent className="max-w-72 text-xs">{item.warning}</TooltipContent>
                                    </Tooltip>
                                  )}

                                  {item.exists && (
                                    <span
                                      className={cn(
                                        "shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-medium",
                                        conflictPolicy === "skip" && "bg-muted text-muted-foreground",
                                        conflictPolicy === "overwrite" && "bg-warning/15 text-warning",
                                        conflictPolicy === "duplicate" && "bg-info/15 text-info"
                                      )}
                                    >
                                      {conflictPolicy === "skip"
                                        ? t("import.statusWillSkip")
                                        : conflictPolicy === "overwrite"
                                          ? t("import.statusWillOverwrite")
                                          : t("import.statusWillDuplicate")}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            )}

            {/* Bottom options: target parent group + conflict policy */}
            {allItems.length > 0 && (
              <div className="grid shrink-0 gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label className="text-xs font-medium">{t("import.targetGroup")}</Label>
                  <GroupSelect
                    value={targetGroupId}
                    onValueChange={setTargetGroupId}
                    placeholder={t("import.keepOriginalGroups")}
                    testId="import-target-group"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label className="text-xs font-medium">{t("import.conflictPolicy")}</Label>
                  <Segmented
                    value={conflictPolicy}
                    onChange={handleConflictPolicyChange}
                    options={policyOptions}
                    aria-label={t("import.conflictPolicy")}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        <DialogFooter className="shrink-0">
          {isResultStep ? (
            <Button onClick={() => handleOpenChange(false)}>{t("action.close")}</Button>
          ) : (
            <>
              <Button variant="outline" disabled={importing} onClick={() => handleOpenChange(false)}>
                {t("action.cancel")}
              </Button>
              <Button onClick={handleExecuteImport} disabled={importing || selected.size === 0}>
                {importing && <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />}
                {importing ? t("import.importing") : t("import.confirmImport", { count: selected.size })}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
