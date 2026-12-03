import { useCallback, useEffect, useImperativeHandle, useMemo, useState, type ComponentType, type Ref } from "react";
import { AlertTriangle, Check, ChevronDown, Settings2, Shield, ShieldCheck, Sparkles, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  cn,
} from "@opskat/ui";
import { useAIStore, resolveConversationSelection } from "@/stores/aiStore";
import { useAssetStore } from "@/stores/assetStore";
import { openSettingsTab } from "@/stores/tabStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import {
  SESSION_PERMISSION_MODES,
  effectiveSessionPermissionMode,
  isSessionModeCapped,
  resolveAssetExplicitPermissionMode,
  type SessionPermissionMode,
} from "@/lib/commandReview";
import { GetCommandReviewState } from "../../../wailsjs/go/extension/Extension";
import type { command_review_svc } from "../../../wailsjs/go/models";

export interface PermissionModePickerHandle {
  cycleMode: () => void;
}

export interface PermissionModePickerProps {
  /** 当前会话 id；未创建会话时为 null（预选暂存到 host tab）。 */
  conversationId: number | null;
  /** 承载该对话的 host tab id：侧边为 sideTabId，工作区为 tabId。 */
  hostTabId: string;
  /** 侧边助手绑定的资产 id（如有），用于检测资产/分组显式权限上限是否收紧当前模式。 */
  linkedAssetId?: number | null;
  ref?: Ref<PermissionModePickerHandle>;
}

interface PermissionModeMeta {
  labelKey: string;
  descKey: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  triggerClassName: string;
  iconClassName: string;
  highlightLabel: boolean;
}

const MODE_META: Record<SessionPermissionMode, PermissionModeMeta> = {
  ask: {
    labelKey: "ai.permissionModeAsk",
    descKey: "ai.permissionModeAskDesc",
    icon: Shield,
    triggerClassName: "text-muted-foreground hover:text-foreground",
    iconClassName: "text-muted-foreground/70",
    highlightLabel: false,
  },
  read_only: {
    labelKey: "ai.permissionModeReadOnly",
    descKey: "ai.permissionModeReadOnlyDesc",
    icon: ShieldCheck,
    triggerClassName: "text-muted-foreground hover:text-foreground",
    iconClassName: "text-muted-foreground/70",
    highlightLabel: false,
  },
  assisted: {
    labelKey: "ai.permissionModeAssisted",
    descKey: "ai.permissionModeAssistedDesc",
    icon: Sparkles,
    triggerClassName: "text-primary hover:text-primary",
    iconClassName: "text-primary",
    highlightLabel: true,
  },
  auto: {
    labelKey: "ai.permissionModeAuto",
    descKey: "ai.permissionModeAutoDesc",
    icon: Zap,
    triggerClassName: "text-warning hover:text-warning",
    iconClassName: "text-warning",
    highlightLabel: true,
  },
};

const EFFECTIVE_MODE_LABEL_KEY: Record<SessionPermissionMode | "autopilot", string> = {
  ask: "ai.permissionModeAsk",
  read_only: "ai.permissionModeReadOnly",
  assisted: "ai.permissionModeAssisted",
  auto: "ai.permissionModeAuto",
  autopilot: "commandReview.mode.autopilot",
};

/**
 * PermissionModePicker —— composer 底栏的「当前会话权限模式」选择器。
 * 支持四种会话权限模式切换、Shift+Tab 快捷循环、切换至自动执行前的二次确认弹窗、
 * 关联资产/分组权限上限收紧提示，以及命令审核器未配置引导。
 */
export function PermissionModePicker({ conversationId, hostTabId, linkedAssetId, ref }: PermissionModePickerProps) {
  const { t } = useTranslation();
  const providers = useAIStore((s) => s.providers);
  const activeProviderId = useAIStore((s) => s.activeProviderId);
  const conversations = useAIStore((s) => s.conversations);
  const pendingProviderByTab = useAIStore((s) => s.pendingProviderByTab);
  const pendingModelByTab = useAIStore((s) => s.pendingModelByTab);
  const pendingReasoningByTab = useAIStore((s) => s.pendingReasoningByTab);
  const pendingPermissionModeByTab = useAIStore((s) => s.pendingPermissionModeByTab);
  const defaultReasoningEffort = useAIStore((s) => s.defaultReasoningEffort);
  const defaultPermissionMode = useAIStore((s) => s.defaultPermissionMode);
  const lastSelectedModel = useAIStore((s) => s.lastSelectedModel);
  const selectConversationPermissionMode = useAIStore((s) => s.selectConversationPermissionMode);

  const linkedAsset = useAssetStore((s) =>
    linkedAssetId != null ? s.assets.find((a) => a.ID === linkedAssetId) : undefined
  );
  const groups = useAssetStore((s) => s.groups);

  const [menuOpen, setMenuOpen] = useState(false);
  const [autoConfirmOpen, setAutoConfirmOpen] = useState(false);
  const [reviewState, setReviewState] = useState<command_review_svc.State | null>(null);

  const selection = useMemo(
    () =>
      resolveConversationSelection(
        {
          providers,
          activeProviderId,
          conversations,
          pendingProviderByTab,
          pendingModelByTab,
          pendingReasoningByTab,
          pendingPermissionModeByTab,
          defaultReasoningEffort,
          defaultPermissionMode,
          lastSelectedModel,
        },
        conversationId,
        hostTabId
      ),
    [
      providers,
      activeProviderId,
      conversations,
      pendingProviderByTab,
      pendingModelByTab,
      pendingReasoningByTab,
      pendingPermissionModeByTab,
      defaultReasoningEffort,
      defaultPermissionMode,
      lastSelectedModel,
      conversationId,
      hostTabId,
    ]
  );

  const currentMode = selection.permissionMode;
  const currentMeta = MODE_META[currentMode];
  const CurrentIcon = currentMeta.icon;

  const ceiling = useMemo(() => resolveAssetExplicitPermissionMode(linkedAsset, groups), [linkedAsset, groups]);
  const effectiveMode = useMemo(() => effectiveSessionPermissionMode(currentMode, ceiling), [currentMode, ceiling]);
  const capped = useMemo(() => isSessionModeCapped(currentMode, ceiling), [currentMode, ceiling]);

  useEffect(() => {
    if (!menuOpen && currentMode !== "assisted") return;
    let cancelled = false;
    void GetCommandReviewState()
      .then((state) => {
        if (!cancelled) setReviewState(state ?? null);
      })
      .catch(() => {
        // 审核器状态读取失败不阻断权限模式切换。
      });
    return () => {
      cancelled = true;
    };
  }, [menuOpen, currentMode]);

  const requestSelectMode = useCallback(
    (targetMode: SessionPermissionMode) => {
      if (targetMode === currentMode) return;
      if (targetMode === "auto") {
        setMenuOpen(false);
        setAutoConfirmOpen(true);
        return;
      }
      void selectConversationPermissionMode({ conversationId, hostTabId, mode: targetMode });
    },
    [conversationId, currentMode, hostTabId, selectConversationPermissionMode]
  );

  const handleConfirmAuto = useCallback(() => {
    setAutoConfirmOpen(false);
    void selectConversationPermissionMode({ conversationId, hostTabId, mode: "auto" });
  }, [conversationId, hostTabId, selectConversationPermissionMode]);

  const cycleMode = useCallback(() => {
    const idx = SESSION_PERMISSION_MODES.indexOf(currentMode);
    const nextMode = SESSION_PERMISSION_MODES[(idx + 1) % SESSION_PERMISSION_MODES.length];
    requestSelectMode(nextMode);
  }, [currentMode, requestSelectMode]);

  useImperativeHandle(ref, () => ({ cycleMode }), [cycleMode]);

  const handleOpenReviewerSettings = () => {
    setMenuOpen(false);
    openSettingsTab(t("nav.settings"), "ai");
    useSettingsUiStore.getState().openSettingsSection("ai", "command-review");
  };

  const reviewerUnconfigured = reviewState?.problem === "not_configured" || reviewState?.problem === "no_reviewer";
  const cappedHint =
    capped && linkedAsset
      ? t("ai.permissionModeCappedHint", {
          asset: linkedAsset.Name,
          effective: t(EFFECTIVE_MODE_LABEL_KEY[effectiveMode]),
        })
      : "";
  const triggerTitle = cappedHint
    ? `${t("ai.permissionModeTitle")}: ${t(currentMeta.labelKey)} · ${cappedHint}`
    : `${t("ai.permissionModeTitle")}: ${t(currentMeta.labelKey)}`;

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              "h-7 shrink-0 gap-1 rounded-lg px-1.5 has-[>svg]:px-1.5 text-xs font-normal",
              currentMeta.triggerClassName
            )}
            data-testid="ai-permission-mode-picker"
            data-mode={currentMode}
            title={triggerTitle}
            aria-label={t("ai.permissionModeTitle")}
          >
            <CurrentIcon className={cn("h-3.5 w-3.5 shrink-0", currentMeta.iconClassName)} aria-hidden />
            <span className={cn(currentMeta.highlightLabel && "font-medium")}>{t(currentMeta.labelKey)}</span>
            {capped && linkedAsset && (
              <span
                data-testid="ai-permission-mode-capped"
                className="inline-flex items-center gap-0.5 rounded bg-warning/15 px-1 py-0.5 text-[11px] font-medium leading-none text-warning"
              >
                <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span>{t("ai.permissionModeCappedShort")}</span>
              </span>
            )}
            <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="w-72">
          <DropdownMenuLabel className="flex items-center justify-between gap-2 px-2 py-1 font-normal">
            <span className="text-xs font-semibold text-muted-foreground">{t("ai.permissionModeTitle")}</span>
            <span className="text-[11px] text-muted-foreground/70">{t("ai.permissionModeShortcutHint")}</span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {SESSION_PERMISSION_MODES.map((mode) => {
            const meta = MODE_META[mode];
            const Icon = meta.icon;
            const isSelected = mode === currentMode;
            return (
              <DropdownMenuItem
                key={mode}
                className={cn("items-start gap-2 px-2 py-1.5", isSelected && "bg-primary/8")}
                data-testid="ai-permission-mode-option"
                data-mode={mode}
                onSelect={() => requestSelectMode(mode)}
              >
                <Icon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", meta.iconClassName)} aria-hidden />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{t(meta.labelKey)}</span>
                    {mode === "read_only" && (
                      <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-primary">
                        {t("ai.permissionModeRecommended")}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] leading-snug text-muted-foreground">{t(meta.descKey)}</span>
                </div>
                <Check className={cn("mt-0.5 h-3.5 w-3.5 shrink-0 text-primary", !isSelected && "invisible")} />
              </DropdownMenuItem>
            );
          })}
          {capped && linkedAsset && (
            <>
              <DropdownMenuSeparator />
              <div
                data-testid="ai-permission-mode-capped-hint"
                className="flex items-start gap-1.5 rounded-sm bg-warning/10 px-2 py-1.5 text-[11px] leading-relaxed text-warning"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{cappedHint}</span>
              </div>
            </>
          )}
          {reviewerUnconfigured && (
            <>
              <DropdownMenuSeparator />
              <div
                data-testid="ai-permission-mode-reviewer-warning"
                className="flex items-start justify-between gap-2 rounded-sm bg-warning/10 px-2 py-1.5 text-[11px] leading-relaxed text-warning"
              >
                <div className="flex min-w-0 items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("ai.permissionModeReviewerUnconfigured")}</span>
                </div>
                <button
                  type="button"
                  data-testid="ai-permission-mode-configure-reviewer"
                  onClick={handleOpenReviewerSettings}
                  className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
                >
                  <Settings2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t("ai.permissionModeConfigureReviewer")}</span>
                </button>
              </div>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmDialog
        open={autoConfirmOpen}
        onOpenChange={setAutoConfirmOpen}
        title={t("ai.permissionModeAutoConfirmTitle")}
        description={t("ai.permissionModeAutoConfirmDesc")}
        cancelText={t("action.cancel")}
        confirmText={t("ai.permissionModeAutoConfirmAction")}
        variant="destructive"
        confirmTestId="ai-permission-mode-auto-confirm"
        onConfirm={handleConfirmAuto}
      />
    </>
  );
}
