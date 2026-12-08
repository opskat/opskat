import { Bot, History, Plus, PanelRightClose, Maximize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@opskat/ui";

interface SideAssistantHeaderProps {
  onToggleCollapse: () => void;
  onOpenHistory: () => void;
  onNewChat: () => void;
  onPromoteToTab: () => void;
  canPromote: boolean;
  showCollapse?: boolean;
}

export function SideAssistantHeader({
  onToggleCollapse,
  onOpenHistory,
  onNewChat,
  onPromoteToTab,
  canPromote,
  showCollapse = false,
}: SideAssistantHeaderProps) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between px-3 py-2 border-b border-panel-divider">
      <div className="flex items-center gap-1.5">
        <Bot className="h-3.5 w-3.5 text-primary" />
        <span className="text-sm font-medium">{t("ai.sidebar.title")}</span>
      </div>
      <TooltipProvider>
        <div className="flex gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={onOpenHistory}
                aria-label={t("ai.sidebar.history")}
                data-history-trigger=""
              >
                <History className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("ai.sidebar.history")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={onPromoteToTab}
                disabled={!canPromote}
                aria-label={t("ai.sidebar.promoteToTab")}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("ai.sidebar.promoteToTab")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                data-testid="ai-new-chat"
                onClick={onNewChat}
                aria-label={t("ai.sidebar.newChat")}
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("ai.sidebar.newChat")}</TooltipContent>
          </Tooltip>
          {showCollapse && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6"
                  onClick={onToggleCollapse}
                  aria-label={t("ai.sidebar.collapse")}
                >
                  <PanelRightClose className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("ai.sidebar.collapse")}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </TooltipProvider>
    </div>
  );
}
