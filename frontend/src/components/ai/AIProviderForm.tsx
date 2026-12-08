import { useState, useCallback, useId } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  ScrollableContainer,
  cn,
} from "@opskat/ui";
import { SecretInput } from "@/components/SecretInput";
import { ExtraHeadersSection } from "./ExtraHeadersSection";
import { hasExtraHeaderError } from "./extraHeaders";
import {
  AI_PROTOCOLS,
  getModelDisplayName,
  getProtocolMeta,
  resolveProviderModels,
  type AIProtocolType,
  type ProviderModelValue,
  type ReasoningEffort,
} from "./protocols";
import { Check, ChevronsUpDown, Loader2, PlugZap, Plus, RefreshCw, SlidersHorizontal, X } from "lucide-react";
import { FetchAIModels, GetModelDefaults, TestAIProviderConnection } from "../../../wailsjs/go/ai/AI";
import { ai } from "../../../wailsjs/go/models";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";

export type { ReasoningEffort, ProviderModelValue };

export interface ExtraHeaderValue {
  name: string;
  value: string;
}

export interface AIProviderFormValues {
  name: string;
  type: string;
  apiBase: string;
  apiKey: string;
  model: string;
  models: ProviderModelValue[];
  maxOutputTokens: number;
  contextWindow: number;
  reasoningEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  extraHeaders: ExtraHeaderValue[];
}

export interface AIProviderFormProps {
  initialValues?: {
    name: string;
    type: string;
    apiBase: string;
    apiKey: string;
    model: string;
    models?: ProviderModelValue[];
    maxOutputTokens: number;
    contextWindow: number;
    reasoningEffort?: ReasoningEffort;
    extraHeaders?: ExtraHeaderValue[];
  };
  /** Locks the provider type (used by wizard where cards handle type selection) */
  providerType?: AIProtocolType;
  showTypeSelector?: boolean;
  onSave: (values: AIProviderFormValues) => Promise<void>;
  submitLabel?: string;
  submitIcon?: React.ReactNode;
  saving?: boolean;
}

interface ModelRow extends ProviderModelValue {
  rowKey: string;
}

let nextModelRowSeq = 0;

function createModelRowKey(): string {
  nextModelRowSeq += 1;
  return `model-row-${nextModelRowSeq}`;
}

function normalizeDisplayName(id: string, displayName?: string): string | undefined {
  const trimmed = displayName?.trim();
  if (!trimmed || trimmed === id) return undefined;
  return trimmed;
}

function formatTokenCompact(tokens: number): string {
  if (!tokens || tokens <= 0) return "—";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1024 && (tokens & (tokens - 1)) === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

function buildInitialModels(initialValues?: AIProviderFormProps["initialValues"]): ModelRow[] {
  if (!initialValues) return [];
  const resolved = resolveProviderModels({
    model: initialValues.model,
    models: initialValues.models,
  });
  const legacyModelId = initialValues.model?.trim() ?? "";
  let normalized: ProviderModelValue[] = resolved;
  if ((!initialValues.models || initialValues.models.length === 0) && resolved.length === 1) {
    normalized = [
      {
        ...resolved[0],
        maxOutputTokens: initialValues.maxOutputTokens ?? 0,
        contextWindow: initialValues.contextWindow ?? 0,
      },
    ];
  } else if (legacyModelId && !resolved.some((m) => m.id === legacyModelId)) {
    normalized = [
      {
        id: legacyModelId,
        maxOutputTokens: initialValues.maxOutputTokens ?? 0,
        contextWindow: initialValues.contextWindow ?? 0,
      },
      ...resolved,
    ];
  }
  return normalized.map((m) => ({
    ...m,
    rowKey: createModelRowKey(),
  }));
}

export function AIProviderForm({
  initialValues,
  providerType: externalType,
  showTypeSelector = true,
  onSave,
  submitLabel,
  submitIcon,
  saving = false,
}: AIProviderFormProps) {
  const { t } = useTranslation();
  const idPrefix = useId();

  const [formName, setFormName] = useState(initialValues?.name ?? "");
  const [formType, setFormType] = useState<AIProtocolType>(
    () => getProtocolMeta(initialValues?.type ?? externalType).id
  );
  const [formApiBase, setFormApiBase] = useState(initialValues?.apiBase ?? "");
  const [formExtraHeaders, setFormExtraHeaders] = useState<ExtraHeaderValue[]>(initialValues?.extraHeaders ?? []);
  const [extraHeadersOpen, setExtraHeadersOpen] = useState(false);
  const [formApiKey, setFormApiKey] = useState(initialValues?.apiKey ?? "");
  const [formModels, setFormModels] = useState<ModelRow[]>(() => buildInitialModels(initialValues));
  const [expandedRowKeys, setExpandedRowKeys] = useState<Record<string, boolean>>({});
  const [modelInput, setModelInput] = useState("");

  const [modelOptions, setModelOptions] = useState<ai.AIModelInfo[]>([]);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);

  const protocolMeta = getProtocolMeta(formType);

  // When external providerType prop changes (wizard card click), reset relevant fields
  // 渲染期对比上次 externalType/t，替代 effect 里的级联 setState。
  const [prevReset, setPrevReset] = useState<{ externalType?: AIProtocolType; t?: typeof t }>({});
  if (externalType !== prevReset.externalType || t !== prevReset.t) {
    setPrevReset({ externalType, t });
    if (externalType) {
      const meta = getProtocolMeta(externalType);
      setFormType(meta.id);
      setFormName(t(meta.labelKey));
      setFormApiBase("");
      setFormApiKey("");
      setFormModels([]);
      setExpandedRowKeys({});
      setModelInput("");
      setModelOptions([]);
    }
  }

  const filteredModels = modelOptions.filter((m) => {
    const query = modelSearch.trim().toLowerCase();
    if (!query) return true;
    return m.id.toLowerCase().includes(query) || (m.displayName?.toLowerCase().includes(query) ?? false);
  });

  const modelIdCounts = new Map<string, number>();
  for (const row of formModels) {
    const trimmed = row.id.trim();
    if (trimmed) {
      modelIdCounts.set(trimmed, (modelIdCounts.get(trimmed) ?? 0) + 1);
    }
  }
  const hasModelIdError = formModels.some((row) => {
    const trimmed = row.id.trim();
    return !trimmed || (modelIdCounts.get(trimmed) ?? 0) > 1;
  });

  const fillRowDefaults = useCallback(async (rowKey: string, modelId: string) => {
    try {
      const defaults = await GetModelDefaults(modelId);
      if (!defaults) return;
      const defaultDisplay = normalizeDisplayName(modelId, defaults.displayName);
      if (defaults.maxOutputTokens <= 0 && defaults.contextWindow <= 0 && !defaultDisplay) return;
      setFormModels((prev) =>
        prev.map((m) =>
          m.rowKey === rowKey
            ? {
                ...m,
                ...(!m.displayName && defaultDisplay ? { displayName: defaultDisplay } : {}),
                maxOutputTokens:
                  m.maxOutputTokens > 0
                    ? m.maxOutputTokens
                    : defaults.maxOutputTokens > 0
                      ? defaults.maxOutputTokens
                      : m.maxOutputTokens,
                contextWindow:
                  m.contextWindow > 0
                    ? m.contextWindow
                    : defaults.contextWindow > 0
                      ? defaults.contextWindow
                      : m.contextWindow,
              }
            : m
        )
      );
    } catch {
      // Defaults lookup failed; keep entry as added
    }
  }, []);

  const resolveEffectivePayload = useCallback(async (): Promise<AIProviderFormValues> => {
    const merged: ProviderModelValue[] = [];
    const seen = new Set<string>();
    for (const row of formModels) {
      const id = row.id.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const displayName = normalizeDisplayName(id, row.displayName);
      merged.push({
        id,
        ...(displayName ? { displayName } : {}),
        maxOutputTokens: row.maxOutputTokens,
        contextWindow: row.contextWindow,
      });
    }

    const pendingId = modelInput.trim();
    if (pendingId && !seen.has(pendingId)) {
      const matchedFetched = modelOptions.find((m) => m.id === pendingId);
      let displayName = normalizeDisplayName(pendingId, matchedFetched?.displayName);
      let maxOutputTokens = matchedFetched && matchedFetched.maxOutputTokens > 0 ? matchedFetched.maxOutputTokens : 0;
      let contextWindow = matchedFetched && matchedFetched.contextWindow > 0 ? matchedFetched.contextWindow : 0;
      if (maxOutputTokens <= 0 || contextWindow <= 0) {
        try {
          const defaults = await GetModelDefaults(pendingId);
          if (defaults) {
            if (!displayName) displayName = normalizeDisplayName(pendingId, defaults.displayName);
            if (maxOutputTokens <= 0 && defaults.maxOutputTokens > 0) maxOutputTokens = defaults.maxOutputTokens;
            if (contextWindow <= 0 && defaults.contextWindow > 0) contextWindow = defaults.contextWindow;
          }
        } catch {
          // Keep zero defaults if lookup fails
        }
      }
      merged.push({
        id: pendingId,
        ...(displayName ? { displayName } : {}),
        maxOutputTokens,
        contextWindow,
      });
    }

    return {
      name: formName,
      type: formType,
      apiBase: formApiBase,
      apiKey: formApiKey,
      model: merged[0]?.id ?? "",
      models: merged,
      maxOutputTokens: merged[0]?.maxOutputTokens ?? 0,
      contextWindow: merged[0]?.contextWindow ?? 0,
      reasoningEnabled: false,
      reasoningEffort: "none",
      extraHeaders: formExtraHeaders.filter((header) => header.name.trim() !== ""),
    };
  }, [formApiBase, formApiKey, formExtraHeaders, formModels, formName, formType, modelInput, modelOptions]);

  const handleFetchModels = useCallback(async () => {
    if (!formApiKey) {
      toast.error(t("settings.apiKey") + " required");
      return;
    }
    setFetchingModels(true);
    try {
      const models = await FetchAIModels(
        ai.FetchAIModelsInput.createFrom({
          type: formType,
          apiBase: formApiBase || protocolMeta.defaultApiBase,
          apiKey: formApiKey,
          extraHeaders: formExtraHeaders.filter((header) => header.name.trim() !== ""),
        })
      );
      setModelOptions(models || []);
      if (models && models.length > 0) {
        setModelPopoverOpen(true);
      } else {
        toast.info(t("settings.noModelsFound"));
      }
    } catch (e) {
      toast.error(`${t("settings.fetchModelsError")}: ${errorMessage(e)}`);
    } finally {
      setFetchingModels(false);
    }
  }, [formApiKey, formType, formApiBase, protocolMeta.defaultApiBase, formExtraHeaders, t]);

  const handleAddModel = useCallback(async () => {
    const trimmed = modelInput.trim();
    if (!trimmed) return;
    setModelInput("");
    setModelSearch("");
    if (formModels.some((m) => m.id.trim() === trimmed)) {
      return;
    }
    const matchedFetched = modelOptions.find((m) => m.id === trimmed);
    const rowKey = createModelRowKey();
    const displayName = normalizeDisplayName(trimmed, matchedFetched?.displayName);
    const maxOutputTokens = matchedFetched && matchedFetched.maxOutputTokens > 0 ? matchedFetched.maxOutputTokens : 0;
    const contextWindow = matchedFetched && matchedFetched.contextWindow > 0 ? matchedFetched.contextWindow : 0;
    const nextEntry: ModelRow = {
      rowKey,
      id: trimmed,
      ...(displayName ? { displayName } : {}),
      maxOutputTokens,
      contextWindow,
    };
    setFormModels((prev) => [...prev, nextEntry]);

    if (maxOutputTokens <= 0 || contextWindow <= 0) {
      await fillRowDefaults(rowKey, trimmed);
    }
  }, [fillRowDefaults, formModels, modelInput, modelOptions]);

  const handleToggleFetchedModel = useCallback(
    (model: ai.AIModelInfo) => {
      const existing = formModels.find((m) => m.id.trim() === model.id);
      if (existing) {
        setFormModels((prev) => prev.filter((m) => m.rowKey !== existing.rowKey));
        setExpandedRowKeys((prev) => {
          if (!prev[existing.rowKey]) return prev;
          const next = { ...prev };
          delete next[existing.rowKey];
          return next;
        });
        return;
      }
      const rowKey = createModelRowKey();
      const displayName = normalizeDisplayName(model.id, model.displayName);
      const maxOutputTokens = model.maxOutputTokens > 0 ? model.maxOutputTokens : 0;
      const contextWindow = model.contextWindow > 0 ? model.contextWindow : 0;
      const nextEntry: ModelRow = {
        rowKey,
        id: model.id,
        ...(displayName ? { displayName } : {}),
        maxOutputTokens,
        contextWindow,
      };
      setFormModels((prev) => [...prev, nextEntry]);
      if (maxOutputTokens <= 0 || contextWindow <= 0) {
        void fillRowDefaults(rowKey, model.id);
      }
    },
    [fillRowDefaults, formModels]
  );

  const handleRemoveModel = useCallback((rowKey: string) => {
    setFormModels((prev) => prev.filter((m) => m.rowKey !== rowKey));
    setExpandedRowKeys((prev) => {
      if (!prev[rowKey]) return prev;
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
  }, []);

  const toggleModelExpanded = useCallback((rowKey: string) => {
    setExpandedRowKeys((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
  }, []);

  const updateModelRow = useCallback((rowKey: string, patch: Partial<ProviderModelValue>) => {
    setFormModels((prev) => prev.map((m) => (m.rowKey === rowKey ? { ...m, ...patch } : m)));
  }, []);

  const handleTestConnection = useCallback(async () => {
    if (!formApiKey.trim()) {
      toast.error(t("settings.apiKey") + " required");
      return;
    }
    const payload = await resolveEffectivePayload();
    if (!payload.model) {
      toast.error(t("settings.testConnectionNeedModel"));
      return;
    }
    setTestingConnection(true);
    try {
      await TestAIProviderConnection(ai.AIProviderInput.createFrom(payload));
      notifySuccess(t("settings.testConnectionSuccess"));
    } catch (e) {
      toast.error(`${t("settings.testConnectionFailed")}: ${errorMessage(e)}`);
    } finally {
      setTestingConnection(false);
    }
  }, [formApiKey, resolveEffectivePayload, t]);

  const handleSubmit = async () => {
    const payload = await resolveEffectivePayload();
    await onSave(payload);
  };

  return (
    <div className="space-y-4">
      {showTypeSelector && (
        <div className="grid gap-2">
          <Label htmlFor={`${idPrefix}-type`}>{t("settings.providerType")}</Label>
          <Select value={formType} onValueChange={(value) => setFormType(value as AIProtocolType)}>
            <SelectTrigger id={`${idPrefix}-type`} aria-label={t("settings.providerType")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AI_PROTOCOLS.map((protocol) => (
                <SelectItem key={protocol.id} value={protocol.id}>
                  {t(protocol.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      <div className="grid gap-2">
        <Label htmlFor={`${idPrefix}-name`}>{t("settings.providerName")}</Label>
        <Input id={`${idPrefix}-name`} value={formName} onChange={(e) => setFormName(e.target.value)} />
      </div>

      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${idPrefix}-model`}>{t("settings.models")}</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleFetchModels}
            disabled={fetchingModels || !formApiKey}
            className="shrink-0"
          >
            {fetchingModels ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            <span className="ml-1">{fetchingModels ? t("settings.fetchingModels") : t("settings.fetchModels")}</span>
          </Button>
        </div>
        <div className="flex gap-2">
          <Popover open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
            <PopoverAnchor asChild>
              <div className="relative flex-1">
                <Input
                  id={`${idPrefix}-model`}
                  value={modelInput}
                  onChange={(e) => {
                    setModelInput(e.target.value);
                    setModelSearch(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddModel();
                    }
                  }}
                  placeholder={t("settings.addModelPlaceholder")}
                  className={modelOptions.length > 0 ? "pr-8" : undefined}
                />
                {modelOptions.length > 0 && (
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      aria-label={t("settings.selectModel")}
                      title={t("settings.selectModel")}
                    >
                      <ChevronsUpDown className="h-4 w-4" />
                    </button>
                  </PopoverTrigger>
                )}
              </div>
            </PopoverAnchor>
            {modelOptions.length > 0 && (
              <PopoverContent className="p-0 w-[var(--radix-popover-trigger-width)]" align="start">
                <div className="p-2">
                  <Input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={t("settings.selectModel")}
                    className="h-8 text-xs"
                  />
                </div>
                <ScrollableContainer className="max-h-[200px]">
                  <div className="p-1">
                    {filteredModels.length === 0 ? (
                      <p className="text-xs text-muted-foreground text-center py-2">{t("settings.noModelsFound")}</p>
                    ) : (
                      filteredModels.map((model) => {
                        const selected = formModels.some((m) => m.id.trim() === model.id);
                        const displayName = getModelDisplayName(model);
                        const showSecondaryId = displayName !== model.id;
                        return (
                          <button
                            key={model.id}
                            type="button"
                            className="w-full text-left px-2 py-1.5 text-sm rounded-sm hover:bg-accent hover:text-accent-foreground flex items-center justify-between gap-2"
                            onClick={() => handleToggleFetchedModel(model)}
                          >
                            <span className="min-w-0 flex-1">
                              <span
                                className={cn("block truncate text-xs", showSecondaryId ? "font-medium" : "font-mono")}
                              >
                                {displayName}
                              </span>
                              {showSecondaryId && (
                                <span className="block truncate font-mono text-[11px] text-muted-foreground">
                                  {model.id}
                                </span>
                              )}
                            </span>
                            {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </ScrollableContainer>
              </PopoverContent>
            )}
          </Popover>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleAddModel()}
            disabled={!modelInput.trim()}
            className="shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            <span className="ml-1">{t("settings.addModel")}</span>
          </Button>
        </div>
        {formModels.length > 0 && (
          <div className="divide-y divide-border/70 rounded-md border border-border bg-muted/20">
            {formModels.map((model) => {
              const trimmedId = model.id.trim();
              const trimmedDisplay = model.displayName?.trim() ?? "";
              const hasCustomDisplay = trimmedDisplay !== "" && trimmedDisplay !== trimmedId;
              const primaryLabel = hasCustomDisplay ? trimmedDisplay : trimmedId || "—";
              const isExpanded = !!expandedRowKeys[model.rowKey];
              const isEmptyId = trimmedId === "";
              const isDuplicateId = !isEmptyId && (modelIdCounts.get(trimmedId) ?? 0) > 1;
              const hasRowError = isEmptyId || isDuplicateId;
              const hasLimits = model.contextWindow > 0 || model.maxOutputTokens > 0;
              const limitsSummary = hasLimits
                ? `${formatTokenCompact(model.contextWindow)} / ${formatTokenCompact(model.maxOutputTokens)}`
                : null;
              const rowLabel = trimmedId || primaryLabel;

              return (
                <div key={model.rowKey} className={cn("px-2.5 py-1.5", hasRowError && "bg-destructive/5")}>
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span
                        className={cn(
                          "truncate text-xs font-medium",
                          !hasCustomDisplay && "font-mono",
                          hasRowError && "text-destructive"
                        )}
                        title={primaryLabel}
                      >
                        {primaryLabel}
                      </span>
                      {hasCustomDisplay && trimmedId && (
                        <span className="truncate font-mono text-[11px] text-muted-foreground" title={trimmedId}>
                          {trimmedId}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => toggleModelExpanded(model.rowKey)}
                      aria-expanded={isExpanded}
                      aria-label={`${t("settings.modelParams")} ${rowLabel}`}
                      title={t("settings.modelParams")}
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] tabular-nums transition-colors",
                        isExpanded
                          ? "bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      {limitsSummary && <span>{limitsSummary}</span>}
                      <SlidersHorizontal className="h-3 w-3 shrink-0" />
                    </button>

                    <button
                      type="button"
                      onClick={() => handleRemoveModel(model.rowKey)}
                      className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive transition-colors"
                      aria-label={`${t("action.delete")} ${rowLabel}`}
                      title={t("action.delete")}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {isExpanded && (
                    <div className="mt-2 border-t border-border/60 pt-2 space-y-2">
                      <div className="grid grid-cols-2 gap-2">
                        <div className="grid gap-1">
                          <Label
                            htmlFor={`${idPrefix}-${model.rowKey}-display-name`}
                            className="text-[11px] text-muted-foreground"
                          >
                            {t("settings.modelDisplayName")}
                          </Label>
                          <Input
                            id={`${idPrefix}-${model.rowKey}-display-name`}
                            value={model.displayName ?? ""}
                            placeholder={t("settings.modelDisplayNamePlaceholder")}
                            onChange={(e) => updateModelRow(model.rowKey, { displayName: e.target.value })}
                            className="h-7 text-xs"
                          />
                        </div>
                        <div className="grid gap-1">
                          <Label
                            htmlFor={`${idPrefix}-${model.rowKey}-request-id`}
                            className="text-[11px] text-muted-foreground"
                          >
                            {t("settings.modelRequestName")}
                          </Label>
                          <Input
                            id={`${idPrefix}-${model.rowKey}-request-id`}
                            value={model.id}
                            aria-invalid={hasRowError || undefined}
                            onChange={(e) => updateModelRow(model.rowKey, { id: e.target.value })}
                            className={cn("h-7 font-mono text-xs", hasRowError && "border-destructive")}
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="grid gap-1">
                          <Label
                            htmlFor={`${idPrefix}-${model.rowKey}-context-window`}
                            className="text-[11px] text-muted-foreground"
                          >
                            {t("settings.contextWindow")}
                          </Label>
                          <Input
                            id={`${idPrefix}-${model.rowKey}-context-window`}
                            type="number"
                            min={0}
                            value={model.contextWindow}
                            onChange={(e) =>
                              updateModelRow(model.rowKey, {
                                contextWindow: Math.max(0, parseInt(e.target.value, 10) || 0),
                              })
                            }
                            className="h-7 text-xs tabular-nums"
                          />
                        </div>
                        <div className="grid gap-1">
                          <Label
                            htmlFor={`${idPrefix}-${model.rowKey}-max-output`}
                            className="text-[11px] text-muted-foreground"
                          >
                            {t("settings.maxOutputTokens")}
                          </Label>
                          <Input
                            id={`${idPrefix}-${model.rowKey}-max-output`}
                            type="number"
                            min={0}
                            value={model.maxOutputTokens}
                            onChange={(e) =>
                              updateModelRow(model.rowKey, {
                                maxOutputTokens: Math.max(0, parseInt(e.target.value, 10) || 0),
                              })
                            }
                            className="h-7 text-xs tabular-nums"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <p className="text-xs text-muted-foreground">{t("settings.modelsHint")}</p>
      </div>

      <div className="grid gap-2">
        <Label htmlFor={`${idPrefix}-api-base`}>{t("settings.apiBase")}</Label>
        <Input
          id={`${idPrefix}-api-base`}
          value={formApiBase}
          onChange={(e) => setFormApiBase(e.target.value)}
          placeholder={protocolMeta.defaultApiBase}
        />
        {!formApiBase.trim() && <p className="text-xs text-muted-foreground">{t("settings.defaultApiBase")}</p>}
      </div>

      <div className="grid gap-2">
        <Label>{t("settings.apiKey")}</Label>
        <SecretInput
          aria-label={t("settings.apiKey")}
          value={formApiKey}
          onChange={(e) => setFormApiKey(e.target.value)}
          placeholder="sk-..."
        />
      </div>

      <ExtraHeadersSection
        headers={formExtraHeaders}
        open={extraHeadersOpen}
        onToggle={() => setExtraHeadersOpen(!extraHeadersOpen)}
        onChange={setFormExtraHeaders}
      />

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={handleTestConnection}
          disabled={testingConnection || saving || hasModelIdError || hasExtraHeaderError(formExtraHeaders)}
          className="shrink-0"
        >
          {testingConnection ? (
            <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
          ) : (
            <PlugZap className="h-4 w-4 mr-1.5" />
          )}
          {testingConnection ? t("settings.testingConnection") : t("settings.testConnection")}
        </Button>
        <Button
          type="button"
          onClick={handleSubmit}
          disabled={
            saving ||
            testingConnection ||
            (!formApiBase.trim() && !formApiKey.trim()) ||
            hasModelIdError ||
            hasExtraHeaderError(formExtraHeaders)
          }
          className="flex-1"
        >
          {saving ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : submitIcon}
          {submitLabel ?? t("action.save")}
        </Button>
      </div>
    </div>
  );
}
