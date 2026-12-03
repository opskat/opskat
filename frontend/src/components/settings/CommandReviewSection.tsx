import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AsyncState } from "@/components/common/AsyncState";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Separator,
  cn,
} from "@opskat/ui";
import { AlertTriangle, CheckCircle2, FlaskConical, Loader2, Save, Settings2 } from "lucide-react";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import { useWailsEvent } from "@/hooks/useWailsEvent";
import {
  BUILTIN_LLM_REVIEWER,
  SESSION_PERMISSION_MODES,
  failReasonLabel,
  normalizeSessionPermissionMode,
  unusableReasonLabel,
  type SessionPermissionMode,
} from "@/lib/commandReview";
import {
  getAllowedReasoningEfforts,
  getModelDisplayName,
  normalizeReasoningEffortForProtocol,
  resolveProviderModels,
  type ReasoningEffort,
} from "@/components/ai/protocols";
import { Segmented } from "@/components/asset/fields";
import { useAIStore } from "@/stores/aiStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import {
  GetCommandReviewSettings,
  SaveBuiltinCommandReviewerConfig,
  SaveCommandReviewTimeout,
  SaveDefaultAIPermissionMode,
} from "../../../wailsjs/go/system/System";
import {
  GetCommandReviewState,
  SetCommandReviewer,
  TestCommandReviewer,
} from "../../../wailsjs/go/extension/Extension";
import type { aictx, command_review_svc, system } from "../../../wailsjs/go/models";
import { errorMessage } from "@/lib/errorMessage";

type FailStatus = Pick<system.CommandReviewSettings, "lastFailReason" | "lastFailAt">;

// 与 internal/app/system/command_review.go 的校验一致。
const TIMEOUT_MIN = 1000;
const TIMEOUT_MAX = 60000;

const SESSION_PERMISSION_MODE_LABEL_KEY: Record<SessionPermissionMode, string> = {
  ask: "ai.permissionModeAsk",
  read_only: "ai.permissionModeReadOnly",
  assisted: "ai.permissionModeAssisted",
  auto: "ai.permissionModeAuto",
};

const REASONING_EFFORT_LABEL_KEY: Record<ReasoningEffort, string> = {
  none: "ai.reasoningEffortOff",
  low: "ai.reasoningEffortLow",
  medium: "ai.reasoningEffortMedium",
  high: "ai.reasoningEffortHigh",
  xhigh: "ai.reasoningEffortXHigh",
  max: "ai.reasoningEffortMax",
};

const DEFAULT_AUTO_REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high"];
const VALID_REASONING_EFFORTS = new Set<string>(["none", "low", "medium", "high", "xhigh", "max"]);

function parseReasoningEffort(raw?: string | null): ReasoningEffort {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return VALID_REASONING_EFFORTS.has(normalized) ? (normalized as ReasoningEffort) : "none";
}

/**
 * 命令审核的设置（设置 › AI）。包含新建会话的默认权限模式、审核器切换（含内置 AI 审核器的
 * 供应商/模型/思考深度与测试，以及扩展审核器详情入口）、调用超时与最近一次未恢复的审核失败。
 */
export function CommandReviewSection() {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<command_review_svc.State | null>(null);
  const [settings, setSettings] = useState<system.CommandReviewSettings | null>(null);
  const [timeoutMs, setTimeoutMs] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingDefaultMode, setSavingDefaultMode] = useState(false);

  const [builtinProviderId, setBuiltinProviderId] = useState(0);
  const [builtinModel, setBuiltinModel] = useState("");
  const [builtinReasoningEffort, setBuiltinReasoningEffort] = useState<ReasoningEffort>("none");
  const [savingBuiltin, setSavingBuiltin] = useState(false);
  const [testingBuiltin, setTestingBuiltin] = useState(false);
  const [testResult, setTestResult] = useState<aictx.ReviewInfo | null>(null);

  const providers = useAIStore((s) => s.providers);
  const loadedProvidersRef = useRef(false);

  const focusSection = useSettingsUiStore((s) => s.focusSection);
  const clearFocusSection = useSettingsUiStore((s) => s.clearFocusSection);

  useEffect(() => {
    if (focusSection !== "command-review") return;
    const el = cardRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    clearFocusSection();
  }, [focusSection, clearFocusSection]);

  const applySettings = useCallback((s: system.CommandReviewSettings) => {
    setSettings(s);
    setTimeoutMs(String(s.timeoutMs));
    setBuiltinProviderId(s.providerId ?? 0);
    setBuiltinModel(s.model ?? "");
    setBuiltinReasoningEffort(parseReasoningEffort(s.reasoningEffort));
  }, []);
  const reloadState = useCallback(() => GetCommandReviewState().then(setState), []);

  // 两个读取合成一个加载状态：任一失败都显示原因并可重试，不会停在转圈。
  const [loadStatus, setLoadStatus] = useState<"loading" | "error" | "ready">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(() => {
    Promise.all([GetCommandReviewState(), GetCommandReviewSettings()]).then(
      ([st, se]) => {
        setState(st);
        applySettings(se);
        setLoadStatus("ready");
      },
      (e: unknown) => {
        setLoadError(errorMessage(e));
        setLoadStatus("error");
      }
    );
  }, [applySettings]);

  useEffect(() => {
    load();
  }, [load]);
  const retry = () => {
    setLoadStatus("loading");
    setLoadError(null);
    load();
  };

  const active = state?.reviewers.find((r) => r.name === state.active);
  const isBuiltinActive = active?.name === BUILTIN_LLM_REVIEWER;

  useEffect(() => {
    if (!isBuiltinActive || loadedProvidersRef.current) return;
    loadedProvidersRef.current = true;
    if (useAIStore.getState().providers.length === 0) {
      void useAIStore.getState().loadProviders();
    }
  }, [isBuiltinActive]);

  // 后端在失败出现或恢复时推送最新状态：打开着也能实时更新，不动正在编辑的超时。
  // 订阅之后的每次变化都有事件，所以收到过事件就以最近一次为准——读取设置的回包可能是
  // 事件之前读的旧状态，不能盖掉它。
  const [liveStatus, setLiveStatus] = useState<FailStatus | null>(null);
  useWailsEvent("command-review:status", setLiveStatus);

  const providerGroups = useMemo(
    () =>
      providers.map((provider) => ({
        provider,
        models: resolveProviderModels(provider),
      })),
    [providers]
  );

  const selectReviewer = async (name: string) => {
    try {
      await SetCommandReviewer(name);
      setTestResult(null);
      await reloadState();
      notifySuccess(t("commandReview.settings.reviewerSaved"));
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  };

  const saveDefaultPermissionMode = async (nextMode: SessionPermissionMode) => {
    const current = normalizeSessionPermissionMode(settings?.defaultPermissionMode);
    if (nextMode === current) return;
    setSavingDefaultMode(true);
    try {
      await SaveDefaultAIPermissionMode(nextMode);
      setSettings((prev) =>
        prev ? ({ ...prev, defaultPermissionMode: nextMode } as system.CommandReviewSettings) : prev
      );
      (
        useAIStore.getState() as { setDefaultPermissionMode?: (m: SessionPermissionMode) => void }
      ).setDefaultPermissionMode?.(nextMode);
      notifySuccess(t("commandReview.settings.defaultPermissionModeSaved"));
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setSavingDefaultMode(false);
    }
  };

  const saveTimeout = async () => {
    const ms = Number(timeoutMs);
    if (!Number.isInteger(ms) || ms < TIMEOUT_MIN || ms > TIMEOUT_MAX) {
      toast.error(t("commandReview.settings.timeoutRange", { min: TIMEOUT_MIN, max: TIMEOUT_MAX }));
      return;
    }
    setSaving(true);
    try {
      await SaveCommandReviewTimeout(ms);
      const next = await GetCommandReviewSettings();
      setSettings(next);
      setTimeoutMs(String(next.timeoutMs));
      notifySuccess(t("commandReview.settings.saved"));
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const saveBuiltinConfig = async (opts?: { silent?: boolean }): Promise<boolean> => {
    setSavingBuiltin(true);
    try {
      await SaveBuiltinCommandReviewerConfig(builtinProviderId, builtinModel, builtinReasoningEffort);
      const [nextState, nextSettings] = await Promise.all([GetCommandReviewState(), GetCommandReviewSettings()]);
      if (nextState) setState(nextState);
      if (nextSettings) {
        setSettings(nextSettings);
        setBuiltinProviderId(nextSettings.providerId ?? 0);
        setBuiltinModel(nextSettings.model ?? "");
        setBuiltinReasoningEffort(parseReasoningEffort(nextSettings.reasoningEffort));
      }
      if (!opts?.silent) {
        notifySuccess(t("commandReview.settings.builtinSaved"));
      }
      return true;
    } catch (e: unknown) {
      toast.error(errorMessage(e));
      return false;
    } finally {
      setSavingBuiltin(false);
    }
  };

  if (!state || !settings) {
    return (
      <Card ref={cardRef} id="command-review">
        <CardContent>
          <AsyncState status={loadStatus} error={loadError} onRetry={retry} />
        </CardContent>
      </Card>
    );
  }

  const lastFail: FailStatus = liveStatus ?? settings;
  // 在用的审核器设置没填完（必填项含 API key 有空的）：审核都会失败，直接引导去填它的设置。
  const notConfigured = state.problem === "not_configured" ? active : undefined;
  const openReviewerSettings = (name: string) => {
    if (name === BUILTIN_LLM_REVIEWER) {
      useSettingsUiStore.getState().openSettingsSection("ai", "ai-providers");
      return;
    }
    useSettingsUiStore.getState().openExtensionDetail(name);
  };
  const label = (r: command_review_svc.ReviewerInfo) =>
    r.usable && !r.signed ? `${r.displayName} · ${t("commandReview.settings.unsigned")}` : r.displayName;

  const defaultPermissionMode = normalizeSessionPermissionMode(settings.defaultPermissionMode);

  const savedProviderId = settings.providerId ?? 0;
  const savedModel = settings.model ?? "";
  const savedReasoningEffort = parseReasoningEffort(settings.reasoningEffort);
  const isBuiltinDirty =
    builtinProviderId !== savedProviderId ||
    builtinModel !== savedModel ||
    builtinReasoningEffort !== savedReasoningEffort;

  const selectedProvider = builtinProviderId > 0 ? providers.find((p) => p.id === builtinProviderId) : undefined;
  const modelSelectValue = builtinProviderId > 0 ? `${builtinProviderId}::${builtinModel}` : "auto";
  const hasMatchingModelOption =
    builtinProviderId === 0 ||
    providerGroups.some((g) => g.provider.id === builtinProviderId && g.models.some((m) => m.id === builtinModel));

  const allowedReasoningEfforts: readonly ReasoningEffort[] = selectedProvider
    ? getAllowedReasoningEfforts(selectedProvider.type)
    : DEFAULT_AUTO_REASONING_EFFORTS;
  const reasoningEffortOptions: readonly ReasoningEffort[] = allowedReasoningEfforts.includes(builtinReasoningEffort)
    ? allowedReasoningEfforts
    : [...allowedReasoningEfforts, builtinReasoningEffort];

  const handleModelSelectChange = (val: string) => {
    setTestResult(null);
    if (val === "auto") {
      setBuiltinProviderId(0);
      setBuiltinModel("");
      if (!DEFAULT_AUTO_REASONING_EFFORTS.includes(builtinReasoningEffort)) {
        setBuiltinReasoningEffort("high");
      }
      return;
    }
    const sepIdx = val.indexOf("::");
    if (sepIdx <= 0) return;
    const nextProviderId = Number(val.slice(0, sepIdx));
    const nextModel = val.slice(sepIdx + 2);
    if (!Number.isInteger(nextProviderId) || nextProviderId <= 0) return;
    setBuiltinProviderId(nextProviderId);
    setBuiltinModel(nextModel);
    const nextProvider = providers.find((p) => p.id === nextProviderId);
    if (nextProvider) {
      const nextAllowed = getAllowedReasoningEfforts(nextProvider.type);
      if (!nextAllowed.includes(builtinReasoningEffort)) {
        setBuiltinReasoningEffort(normalizeReasoningEffortForProtocol(nextProvider.type, builtinReasoningEffort));
      }
    }
  };

  const testBuiltinReviewer = async () => {
    setTestingBuiltin(true);
    setTestResult(null);
    try {
      if (isBuiltinDirty) {
        const ok = await saveBuiltinConfig({ silent: true });
        if (!ok) return;
      }
      const res = await TestCommandReviewer(BUILTIN_LLM_REVIEWER);
      setTestResult(res);
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setTestingBuiltin(false);
    }
  };

  return (
    <Card ref={cardRef} id="command-review">
      <CardHeader>
        <CardTitle className="text-base">{t("commandReview.settings.title")}</CardTitle>
        <CardDescription>{t("commandReview.settings.desc")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div data-testid="default-permission-mode-section" className="grid gap-1.5">
          <Label>{t("commandReview.settings.defaultPermissionMode")}</Label>
          <Segmented
            value={defaultPermissionMode}
            onChange={saveDefaultPermissionMode}
            aria-label={t("commandReview.settings.defaultPermissionMode")}
            options={SESSION_PERMISSION_MODES.map((mode) => ({
              value: mode,
              label: t(SESSION_PERMISSION_MODE_LABEL_KEY[mode]),
              testid: `default-permission-mode-${mode}`,
              disabled: savingDefaultMode,
            }))}
          />
          <p className="text-xs text-muted-foreground">{t("commandReview.settings.defaultPermissionModeHint")}</p>
        </div>

        <Separator />

        <p data-testid="command-review-disclosure" className="text-sm text-warning">
          {t("commandReview.settings.disclosure")}
        </p>
        <div className="grid gap-1.5">
          <Label>{t("commandReview.settings.reviewer")}</Label>
          {state.reviewers.length > 1 ? (
            <Segmented
              value={state.selected}
              onChange={selectReviewer}
              aria-label={t("commandReview.settings.reviewer")}
              options={state.reviewers.map((r) => ({
                value: r.name,
                label: label(r),
                disabled: !r.usable,
                testid: `command-reviewer-${r.name}`,
              }))}
            />
          ) : (
            active && (
              <p data-testid="command-reviewer-active" className="text-sm">
                {label(active)}
              </p>
            )
          )}
          {active && !notConfigured && !isBuiltinActive && (
            <div>
              <Button variant="outline" size="sm" className="gap-1" onClick={() => openReviewerSettings(active.name)}>
                <Settings2 className="h-3.5 w-3.5" />
                {t("commandReview.settings.configureReviewer")}
              </Button>
            </div>
          )}
          {state.reviewers
            .filter((r) => !r.usable)
            .map((r) => (
              <p key={r.name} data-testid="command-reviewer-unusable" className="text-xs text-warning">
                {t("commandReview.settings.reviewerUnusable", {
                  name: r.displayName,
                  reason: unusableReasonLabel(t, r.reason),
                })}
              </p>
            ))}
          {notConfigured ? (
            <div
              data-testid="command-review-not-configured"
              className="flex items-start gap-1.5 rounded-md bg-warning/15 px-2.5 py-2 text-xs text-foreground"
            >
              <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
              <span>
                {t("commandReview.settings.notConfigured", { name: notConfigured.displayName })}
                <button
                  type="button"
                  onClick={() => openReviewerSettings(notConfigured.name)}
                  className="ml-1 font-medium underline-offset-2 hover:underline"
                >
                  {t("commandReview.settings.openReviewerSettings")}
                </button>
              </span>
            </div>
          ) : (
            state.problem && (
              <div
                data-testid="command-review-problem"
                className="flex items-start gap-1.5 rounded-md bg-warning/15 px-2.5 py-2 text-xs text-foreground"
              >
                <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
                <span>
                  {state.reviewers.length === 0
                    ? t("commandReview.settings.noReviewer")
                    : state.reviewers.length > 1 && !state.selected
                      ? t("commandReview.settings.selectReviewer")
                      : failReasonLabel(t, state.problem)}
                </span>
              </div>
            )
          )}
        </div>

        {isBuiltinActive && (
          <div
            data-testid="builtin-reviewer-config"
            className="space-y-3 rounded-lg border border-border bg-muted/25 p-3.5"
          >
            <div className="text-xs font-medium text-foreground">{t("commandReview.settings.builtinConfigTitle")}</div>

            {providers.length === 0 && (
              <div
                data-testid="builtin-reviewer-no-provider"
                className="flex items-center justify-between gap-2 rounded-md bg-warning/15 px-2.5 py-2 text-xs text-foreground"
              >
                <div className="flex items-start gap-1.5">
                  <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
                  <span>{t("commandReview.settings.builtinNoProviderHint")}</span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="shrink-0"
                  onClick={() => useSettingsUiStore.getState().openSettingsSection("ai", "ai-providers")}
                >
                  {t("commandReview.settings.builtinOpenProviders")}
                </Button>
              </div>
            )}

            <div className="grid gap-1.5 max-w-md">
              <Label htmlFor="builtin-reviewer-model-select">{t("commandReview.settings.builtinProviderModel")}</Label>
              <Select value={modelSelectValue} onValueChange={handleModelSelectChange}>
                <SelectTrigger
                  id="builtin-reviewer-model-select"
                  data-testid="builtin-reviewer-model-select"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{t("commandReview.settings.builtinAutoProvider")}</SelectItem>
                  {!hasMatchingModelOption && !selectedProvider && (
                    <SelectItem value={modelSelectValue}>
                      <span className="truncate font-mono">{builtinModel || `#${builtinProviderId}`}</span>
                    </SelectItem>
                  )}
                  {providerGroups.map(({ provider, models }) => {
                    const needsGroupFallback = !hasMatchingModelOption && selectedProvider?.id === provider.id;
                    if (models.length === 0 && !needsGroupFallback) return null;
                    return (
                      <SelectGroup key={provider.id}>
                        <SelectLabel>{provider.name}</SelectLabel>
                        {models.map((m) => {
                          const displayName = getModelDisplayName(m);
                          const hasDistinctDisplayName = displayName !== m.id;
                          return (
                            <SelectItem key={`${provider.id}::${m.id}`} value={`${provider.id}::${m.id}`}>
                              <span className={cn("truncate", !hasDistinctDisplayName && "font-mono")}>
                                {displayName}
                              </span>
                              {hasDistinctDisplayName && (
                                <span className="truncate font-mono text-xs text-muted-foreground">{m.id}</span>
                              )}
                            </SelectItem>
                          );
                        })}
                        {needsGroupFallback && (
                          <SelectItem value={modelSelectValue}>
                            <span className="truncate font-mono">{builtinModel || provider.name}</span>
                          </SelectItem>
                        )}
                      </SelectGroup>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            <div className="grid gap-1.5 max-w-xs">
              <Label htmlFor="builtin-reviewer-reasoning-select">
                {t("commandReview.settings.builtinReasoningEffort")}
              </Label>
              <Select
                value={builtinReasoningEffort}
                onValueChange={(v) => {
                  setBuiltinReasoningEffort(v as ReasoningEffort);
                  setTestResult(null);
                }}
              >
                <SelectTrigger
                  id="builtin-reviewer-reasoning-select"
                  data-testid="builtin-reviewer-reasoning-select"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {reasoningEffortOptions.map((effort) => (
                    <SelectItem key={effort} value={effort}>
                      {t(REASONING_EFFORT_LABEL_KEY[effort])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t("commandReview.settings.builtinReasoningHint")}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                type="button"
                size="sm"
                data-testid="builtin-reviewer-save"
                onClick={() => void saveBuiltinConfig()}
                disabled={savingBuiltin || testingBuiltin}
                className="gap-1.5"
              >
                {savingBuiltin ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                {t("action.save")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="builtin-reviewer-test"
                onClick={() => void testBuiltinReviewer()}
                disabled={savingBuiltin || testingBuiltin}
                className="gap-1.5"
              >
                {testingBuiltin ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FlaskConical className="h-3.5 w-3.5" />
                )}
                {testingBuiltin ? t("commandReview.settings.builtinTesting") : t("commandReview.settings.builtinTest")}
              </Button>
            </div>

            {testResult && (
              <div
                data-testid="builtin-reviewer-test-result"
                className={cn(
                  "flex items-start gap-1.5 rounded-md px-2.5 py-2 text-xs",
                  testResult.outcome === "pass"
                    ? "bg-success/15 text-success"
                    : testResult.outcome === "reject"
                      ? "bg-warning/15 text-warning"
                      : "bg-destructive/15 text-destructive"
                )}
              >
                {testResult.outcome === "pass" ? (
                  <CheckCircle2 aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {testResult.outcome === "pass"
                    ? t("commandReview.settings.builtinTestPass", { ms: testResult.duration_ms ?? 0 })
                    : testResult.outcome === "reject"
                      ? t("commandReview.settings.builtinTestReject")
                      : t("commandReview.settings.builtinTestFail", { reason: failReasonLabel(t, testResult.reason) })}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="grid gap-1.5 max-w-xs">
          <Label htmlFor="command-review-timeout">{t("commandReview.settings.timeout")}</Label>
          <div className="flex gap-2">
            <Input
              id="command-review-timeout"
              type="number"
              min={TIMEOUT_MIN}
              max={TIMEOUT_MAX}
              step={500}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value)}
            />
            <Button onClick={saveTimeout} disabled={saving} variant="outline" className="gap-1 shrink-0">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {t("commandReview.settings.save")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t("commandReview.settings.timeoutHint")}</p>
        </div>

        {lastFail.lastFailReason && (
          <div
            data-testid="command-review-last-fail"
            className="flex items-start gap-1.5 rounded-md bg-warning/15 px-2.5 py-2 text-xs text-foreground"
          >
            <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
            <span>
              {t("commandReview.settings.lastFail", {
                reason: failReasonLabel(t, lastFail.lastFailReason),
                time: new Date(lastFail.lastFailAt).toLocaleString(),
              })}
            </span>
          </div>
        )}

        <p className="text-xs text-muted-foreground">{t("commandReview.settings.notice")}</p>
      </CardContent>
    </Card>
  );
}
