import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AsyncState } from "@/components/common/AsyncState";
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Label, Separator } from "@opskat/ui";
import { AlertTriangle, Loader2, Save, Settings2 } from "lucide-react";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import { useWailsEvent } from "@/hooks/useWailsEvent";
import {
  SESSION_PERMISSION_MODES,
  failReasonLabel,
  normalizeSessionPermissionMode,
  unusableReasonLabel,
  type SessionPermissionMode,
} from "@/lib/commandReview";
import { Segmented } from "@/components/asset/fields";
import { useAIStore } from "@/stores/aiStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import {
  GetCommandReviewSettings,
  SaveCommandReviewTimeout,
  SaveDefaultAIPermissionMode,
} from "../../../wailsjs/go/system/System";
import { GetCommandReviewState, SetCommandReviewer } from "../../../wailsjs/go/extension/Extension";
import type { command_review_svc, system } from "../../../wailsjs/go/models";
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

/**
 * 命令审核的设置（设置 › AI）。新建会话的默认权限模式在最上面；审核由审核器来做：这里显示
 * 实际在用的审核器，有多个时选用哪个，没有可用的时说明原因；审核器自己的设置（API key、模型等）
 * 与"保存并测试"在扩展详情里，这里给个入口。宿主侧只有调用超时，另有本次启动以来最近一次
 * 还没恢复的审核失败（之后审核成功就不再显示）。
 */
export function CommandReviewSection() {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<command_review_svc.State | null>(null);
  const [settings, setSettings] = useState<system.CommandReviewSettings | null>(null);
  const [timeoutMs, setTimeoutMs] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingDefaultMode, setSavingDefaultMode] = useState(false);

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

  // 后端在失败出现或恢复时推送最新状态：打开着也能实时更新，不动正在编辑的超时。
  // 订阅之后的每次变化都有事件，所以收到过事件就以最近一次为准——读取设置的回包可能是
  // 事件之前读的旧状态，不能盖掉它。
  const [liveStatus, setLiveStatus] = useState<FailStatus | null>(null);
  useWailsEvent("command-review:status", setLiveStatus);

  const selectReviewer = async (name: string) => {
    try {
      await SetCommandReviewer(name);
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
      useAIStore.getState().setDefaultPermissionMode(nextMode);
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
      applySettings(await GetCommandReviewSettings());
      notifySuccess(t("commandReview.settings.saved"));
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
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
  const active = state.reviewers.find((r) => r.name === state.active);
  // 在用的审核器设置没填完（必填项含 API key 有空的）：审核都会失败，直接引导去填它的设置。
  const notConfigured = state.problem === "not_configured" ? active : undefined;
  const openReviewerSettings = (name: string) => useSettingsUiStore.getState().openExtensionDetail(name);
  const label = (r: command_review_svc.ReviewerInfo) =>
    r.usable && !r.signed ? `${r.displayName} · ${t("commandReview.settings.unsigned")}` : r.displayName;

  const defaultPermissionMode = normalizeSessionPermissionMode(settings.defaultPermissionMode);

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
          {active && !notConfigured && (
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

        <div className="grid gap-1.5 sm:max-w-xs">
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
