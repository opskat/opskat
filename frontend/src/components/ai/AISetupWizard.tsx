import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, cn } from "@opskat/ui";
import { useAIStore } from "@/stores/aiStore";
import { CreateAIProvider, SetActiveAIProvider } from "../../../wailsjs/go/ai/AI";
import { ai } from "../../../wailsjs/go/models";
import { Bot, Cpu, Zap, Sparkles, ArrowRight, Settings, SquareTerminal } from "lucide-react";
import { toast } from "sonner";
import { AIProviderForm, type AIProviderFormValues } from "./AIProviderForm";
import { AI_PROTOCOLS, getProtocolMeta, type AIProtocolType } from "./protocols";
import { openSettingsTab } from "@/stores/tabStore";
import { errorMessage } from "@/lib/errorMessage";

const PROTOCOL_CARD_META: Record<
  AIProtocolType,
  {
    icon: typeof Zap;
    iconWrapClass: string;
    iconClass: string;
    subtitleKey?: string;
    subtitleText?: string;
    subtitleClass: string;
    descKey: string;
  }
> = {
  openai: {
    icon: Zap,
    iconWrapClass: "bg-primary/10",
    iconClass: "text-primary",
    subtitleKey: "setup.recommended",
    subtitleClass: "text-primary",
    descKey: "setup.openAICompatibleDesc",
  },
  openai_responses: {
    icon: Cpu,
    iconWrapClass: "bg-info/10",
    iconClass: "text-info",
    subtitleText: "Responses API",
    subtitleClass: "text-muted-foreground",
    descKey: "setup.openaiResponsesDesc",
  },
  anthropic: {
    icon: Sparkles,
    iconWrapClass: "bg-warning/10",
    iconClass: "text-warning",
    subtitleText: "Claude API",
    subtitleClass: "text-muted-foreground",
    descKey: "setup.anthropicDesc",
  },
};

export function AISetupWizard() {
  const { t } = useTranslation();
  const [providerType, setProviderType] = useState<AIProtocolType | null>(null);
  const [saving, setSaving] = useState(false);

  const goToSettings = () => {
    openSettingsTab(t("nav.settings"), "ai");
  };

  const handleSave = async (values: AIProviderFormValues) => {
    setSaving(true);
    try {
      const created = await CreateAIProvider(ai.AIProviderInput.createFrom(values));
      await SetActiveAIProvider(created.id);
      await useAIStore.getState().checkConfigured();
      await useAIStore.getState().fetchConversations();
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full overflow-y-auto">
      <div className="@container m-auto w-full max-w-2xl p-6 space-y-6">
        {/* Header */}
        <div className="flex items-center gap-2.5">
          <Bot className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("setup.title")}</h2>
        </div>

        {/* opsctl Plugin Banner */}
        <div className="rounded-xl border border-border/60 bg-gradient-to-r from-primary/5 to-primary/5 p-5 flex flex-col items-start gap-3 @md:flex-row @md:items-center @md:gap-4">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center gap-2">
              <SquareTerminal className="h-4 w-4 text-primary" />
              <span className="text-sm font-semibold">{t("setup.opsctlBannerTitle")}</span>
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">{t("setup.opsctlBannerDesc")}</p>
            <div className="flex flex-wrap gap-1.5">
              {["Claude Code", "Codex", "Gemini CLI"].map((tag) => (
                <span
                  key={tag}
                  className="text-[11px] font-medium text-muted-foreground bg-muted/60 rounded px-2 py-0.5 font-mono"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={goToSettings} className="shrink-0">
            {t("setup.goToSettings")}
            <ArrowRight className="h-3.5 w-3.5 ml-1" />
          </Button>
        </div>

        {/* Provider Type Selection */}
        <div className="space-y-3">
          <h3 className="text-sm font-semibold">{t("setup.selectProvider")}</h3>
          <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3 @xl:gap-3">
            {AI_PROTOCOLS.map((protocol) => {
              const cardMeta = PROTOCOL_CARD_META[protocol.id];
              const Icon = cardMeta.icon;
              const selected = providerType === protocol.id;
              return (
                <button
                  key={protocol.id}
                  type="button"
                  onClick={() => setProviderType(protocol.id)}
                  className={cn(
                    "rounded-lg border-2 p-3 text-left transition-colors hover:border-primary/50 @xl:p-4",
                    selected ? "border-primary bg-primary/5" : "border-border"
                  )}
                >
                  <div className="flex items-center gap-2.5 mb-2">
                    <div
                      className={cn(
                        "flex items-center justify-center h-9 w-9 shrink-0 rounded-lg",
                        cardMeta.iconWrapClass
                      )}
                    >
                      <Icon className={cn("h-4.5 w-4.5", cardMeta.iconClass)} />
                    </div>
                    <div className="min-w-0">
                      <div className="font-medium text-sm leading-tight">{t(protocol.labelKey)}</div>
                      <div className={cn("text-[11px] font-medium mt-0.5", cardMeta.subtitleClass)}>
                        {cardMeta.subtitleKey ? t(cardMeta.subtitleKey) : cardMeta.subtitleText}
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">{t(cardMeta.descKey)}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Configuration Form */}
        {providerType && (
          <div className="space-y-4">
            <div className="rounded-lg border p-5">
              <h3 className="text-sm font-semibold mb-4">
                {t("setup.configureProvider", {
                  provider: t(getProtocolMeta(providerType).labelKey),
                })}
              </h3>
              <AIProviderForm
                key={providerType}
                providerType={providerType}
                showTypeSelector={false}
                onSave={handleSave}
                saving={saving}
                submitLabel={t("setup.complete")}
                submitIcon={<ArrowRight className="h-4 w-4 mr-1.5" />}
              />
            </div>
          </div>
        )}

        {/* Bottom Hint */}
        <div className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <Settings className="h-3 w-3" />
          <span>{t("setup.settingsHint")}</span>
        </div>
      </div>
    </div>
  );
}
