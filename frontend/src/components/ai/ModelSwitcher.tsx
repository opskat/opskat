import { Fragment, useMemo } from "react";
import { Cpu, ChevronDown, Check, Server, Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  cn,
} from "@opskat/ui";
import { useAIStore, resolveConversationSelection } from "@/stores/aiStore";
import { openSettingsTab } from "@/stores/tabStore";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { getModelDisplayName, getProtocolMeta, resolveProviderModels } from "@/components/ai/protocols";

interface ModelSwitcherProps {
  /** 当前会话 id；未创建会话时为 null（预选暂存到 host tab）。 */
  conversationId: number | null;
  /** 承载该对话的 host tab id：侧边为 sideTabId，工作区为 tabId。 */
  hostTabId: string;
}

/**
 * ModelSwitcher —— composer 底栏的「按会话切换供应商与模型」入口。
 * 配置了 ≥1 个供应商即常驻展示；触发按钮始终显示模型名，底栏够宽（@md）时前缀供应商名，
 * 窄侧栏只留模型名，避免两段都被截断（完整名称在 title 里），
 * 下拉按供应商分组并列出各自配置的全部模型，支持跨供应商与同供应商多模型切换。
 */
export function ModelSwitcher({ conversationId, hostTabId }: ModelSwitcherProps) {
  const { t } = useTranslation();
  const providers = useAIStore((s) => s.providers);
  const activeProviderId = useAIStore((s) => s.activeProviderId);
  const conversations = useAIStore((s) => s.conversations);
  const pendingProviderByTab = useAIStore((s) => s.pendingProviderByTab);
  const pendingModelByTab = useAIStore((s) => s.pendingModelByTab);
  const pendingReasoningByTab = useAIStore((s) => s.pendingReasoningByTab);
  const defaultReasoningEffort = useAIStore((s) => s.defaultReasoningEffort);
  const lastSelectedModel = useAIStore((s) => s.lastSelectedModel);
  const selectConversationProvider = useAIStore((s) => s.selectConversationProvider);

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

  const { provider: currentProvider, providerId: currentProviderId, model: currentModel } = selection;
  const currentModelEntry = currentProvider
    ? resolveProviderModels(currentProvider).find((m) => m.id === currentModel)
    : undefined;
  const currentModelLabel = currentModelEntry ? getModelDisplayName(currentModelEntry) : currentModel;
  const modelTitlePart =
    currentModelLabel && currentModel && currentModelLabel !== currentModel
      ? `${currentModelLabel} (${currentModel})`
      : currentModelLabel;
  const fullLabel = currentProvider
    ? modelTitlePart
      ? `${currentProvider.name} · ${modelTitlePart}`
      : currentProvider.name
    : modelTitlePart;

  const openSettings = () => {
    openSettingsTab(t("nav.settings"), "ai");
    useSettingsUiStore.getState().openSettingsSection("ai", "ai-providers");
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 min-w-0 max-w-full shrink overflow-hidden gap-1 rounded-lg px-1.5 has-[>svg]:px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
          data-testid="ai-model-switcher"
          data-provider-id={currentProviderId}
          data-model={currentModel}
          title={fullLabel || t("ai.selectProviderModel")}
          aria-label={t("ai.selectProviderModel")}
        >
          <Cpu className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {currentProvider?.name && (
              <span className="hidden min-w-0 max-w-[6rem] truncate text-muted-foreground @md:inline">
                {currentProvider.name}
              </span>
            )}
            {currentProvider?.name && currentModelLabel && (
              <span className="hidden shrink-0 text-muted-foreground/50 @md:inline" aria-hidden="true">
                ·
              </span>
            )}
            <span className="min-w-0 max-w-[12rem] truncate font-medium text-foreground">{currentModelLabel}</span>
          </span>
          <ChevronDown className="hidden h-3 w-3 shrink-0 opacity-60 @md:block" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-80 w-72 overflow-y-auto">
        <DropdownMenuLabel className="flex items-center justify-between gap-2 px-2 py-1 font-normal">
          <span className="text-xs font-semibold text-muted-foreground">{t("ai.selectProviderModel")}</span>
          <span className="text-[11px] text-muted-foreground/70">{t("ai.modelScopeHint")}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {providers.map((p, index) => {
          const protocol = getProtocolMeta(p.type);
          const models = resolveProviderModels(p);

          return (
            <Fragment key={p.id}>
              {index > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup data-testid="ai-model-provider-group" data-provider-id={p.id}>
                <DropdownMenuLabel
                  data-testid="ai-model-provider-header"
                  className="flex items-center justify-between gap-2 rounded-sm bg-muted/40 px-2 py-1 text-[11px] font-semibold text-muted-foreground"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Server className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                    <span className="truncate">{p.name}</span>
                  </span>
                  <span className="shrink-0 rounded bg-muted/80 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                    {t(protocol.shortLabelKey)}
                  </span>
                </DropdownMenuLabel>
                {models.length > 0 ? (
                  models.map((m) => {
                    const isSelected = p.id === currentProviderId && m.id === currentModel;
                    const displayName = getModelDisplayName(m);
                    const hasDistinctDisplayName = displayName !== m.id;
                    return (
                      <DropdownMenuItem
                        key={`${p.id}:${m.id}`}
                        className={cn("gap-2 pl-6 pr-2 py-1.5", isSelected && "bg-primary/8")}
                        data-testid="ai-model-option"
                        data-provider-id={p.id}
                        data-model={m.id}
                        onSelect={() => {
                          if (isSelected) return;
                          void selectConversationProvider({
                            conversationId,
                            hostTabId,
                            providerId: p.id,
                            model: m.id,
                          });
                        }}
                      >
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span
                            className={cn(
                              "truncate text-xs font-medium text-foreground",
                              !hasDistinctDisplayName && "font-mono"
                            )}
                          >
                            {displayName}
                          </span>
                          {hasDistinctDisplayName && (
                            <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                              {m.id}
                            </span>
                          )}
                        </div>
                        <Check className={cn("h-4 w-4 shrink-0 text-primary", !isSelected && "invisible")} />
                      </DropdownMenuItem>
                    );
                  })
                ) : (
                  <DropdownMenuItem
                    className={cn(
                      "gap-2 pl-6 pr-2 py-1.5",
                      p.id === currentProviderId && !currentModel && "bg-primary/8"
                    )}
                    data-testid="ai-model-option"
                    data-provider-id={p.id}
                    data-model=""
                    onSelect={() => {
                      if (p.id === currentProviderId && !currentModel) return;
                      void selectConversationProvider({ conversationId, hostTabId, providerId: p.id });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-muted-foreground">
                      {p.name}
                    </span>
                    <Check
                      className={cn(
                        "h-4 w-4 shrink-0 text-primary",
                        !(p.id === currentProviderId && !currentModel) && "invisible"
                      )}
                    />
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            </Fragment>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="ai-manage-models"
          className="gap-2 text-muted-foreground"
          onSelect={openSettings}
        >
          <Settings2 className="h-3.5 w-3.5" />
          {t("ai.manageModels")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
