import { useMemo } from "react";
import { Brain, ChevronDown, Check, Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  cn,
} from "@opskat/ui";
import { useAIStore, resolveConversationSelection } from "@/stores/aiStore";
import { getAllowedReasoningEfforts, isKnownNonReasoningModel, type ReasoningEffort } from "@/components/ai/protocols";

interface ReasoningEffortPickerProps {
  /** 当前会话 id；未创建会话时为 null（预选暂存到 host tab）。 */
  conversationId: number | null;
  /** 承载该对话的 host tab id：侧边为 sideTabId，工作区为 tabId。 */
  hostTabId: string;
}

const EFFORT_LABEL_KEY: Record<ReasoningEffort, string> = {
  // none 不发送思考参数，由模型按自身默认处理（并非一律关闭思考），所以叫「默认」。
  none: "ai.reasoningEffortDefault",
  low: "ai.reasoningEffortLow",
  medium: "ai.reasoningEffortMedium",
  high: "ai.reasoningEffortHigh",
  xhigh: "ai.reasoningEffortXHigh",
  max: "ai.reasoningEffortMax",
};

/**
 * ReasoningEffortPicker —— composer 底栏的「当前会话思考深度」选择器。
 * 按当前会话协议展示支持档位；命中已知非推理模型时展示温和提示但绝不硬锁，
 * 避免中转别名模型被误判禁用。
 */
export function ReasoningEffortPicker({ conversationId, hostTabId }: ReasoningEffortPickerProps) {
  const { t } = useTranslation();
  const providers = useAIStore((s) => s.providers);
  const activeProviderId = useAIStore((s) => s.activeProviderId);
  const conversations = useAIStore((s) => s.conversations);
  const pendingProviderByTab = useAIStore((s) => s.pendingProviderByTab);
  const pendingModelByTab = useAIStore((s) => s.pendingModelByTab);
  const pendingReasoningByTab = useAIStore((s) => s.pendingReasoningByTab);
  const defaultReasoningEffort = useAIStore((s) => s.defaultReasoningEffort);
  const lastSelectedModel = useAIStore((s) => s.lastSelectedModel);
  const selectConversationReasoningEffort = useAIStore((s) => s.selectConversationReasoningEffort);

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
          defaultReasoningEffort,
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
      defaultReasoningEffort,
      lastSelectedModel,
      conversationId,
      hostTabId,
    ]
  );

  if (providers.length === 0) return null;

  const allowedEfforts = getAllowedReasoningEfforts(selection.protocolType);
  const currentEffort = selection.reasoningEffort;
  const isEnabled = currentEffort !== "none";
  const maybeUnsupported = isKnownNonReasoningModel(selection.model);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            "h-7 shrink-0 gap-1 rounded-lg px-1.5 has-[>svg]:px-1.5 text-xs font-normal",
            isEnabled ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"
          )}
          data-testid="ai-reasoning-effort-picker"
          data-effort={currentEffort}
          title={`${t("ai.reasoningEffortTitle")}: ${t(EFFORT_LABEL_KEY[currentEffort])}`}
          aria-label={t("ai.reasoningEffortTitle")}
        >
          <Brain className={cn("h-3.5 w-3.5 shrink-0", isEnabled ? "text-primary" : "text-muted-foreground/70")} />
          <span className={cn(isEnabled ? "font-medium" : "hidden @md:inline")}>
            {t(EFFORT_LABEL_KEY[currentEffort])}
          </span>
          <ChevronDown className="hidden h-3 w-3 shrink-0 opacity-60 @md:block" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-64">
        <DropdownMenuLabel className="py-1 text-xs font-semibold text-muted-foreground">
          {t("ai.reasoningEffortTitle")}
        </DropdownMenuLabel>
        {allowedEfforts.map((effort) => {
          const isSelected = effort === currentEffort;
          return (
            <DropdownMenuItem
              key={effort}
              className="justify-between gap-2 text-xs"
              data-testid="ai-reasoning-effort-option"
              data-effort={effort}
              onSelect={() => {
                if (isSelected) return;
                void selectConversationReasoningEffort({ conversationId, hostTabId, effort });
              }}
            >
              <span className="flex min-w-0 flex-col">
                <span>{t(EFFORT_LABEL_KEY[effort])}</span>
                {effort === "none" && (
                  <span className="text-[11px] leading-snug text-muted-foreground">
                    {t("ai.reasoningEffortDefaultHint")}
                  </span>
                )}
              </span>
              <Check className={cn("h-3.5 w-3.5 shrink-0 text-primary", !isSelected && "invisible")} />
            </DropdownMenuItem>
          );
        })}
        {maybeUnsupported && (
          <>
            <DropdownMenuSeparator />
            <div
              data-testid="ai-reasoning-unsupported-hint"
              className="flex items-start gap-1.5 px-2 py-1.5 text-[11px] leading-relaxed text-warning"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t("ai.reasoningMaybeUnsupportedHint")}</span>
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
