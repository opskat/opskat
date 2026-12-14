import { memo, useCallback, useMemo } from "react";
import { Copy, Pencil, RotateCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { notifyCopied } from "@/lib/notify";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@opskat/ui";
import type { ChatMessage } from "@/stores/aiStore";
import { useCompact } from "@/components/ai/AIChatContentContext";
import { MessageAttachmentList } from "@/components/ai/AttachmentDisplay";
import { extractAttachmentsFromBlocks } from "@/lib/aiAttachments";
import { openMentionTarget } from "@/lib/openMentionTarget";
import { parseMentionContent } from "@/lib/mentionXml";

// 单独控制用户消息选中态，保证主色气泡里也能明确看到选区范围。
const userMessageSelectionClass = "select-text selection:bg-white/35 selection:text-primary-foreground";

// 统一复制提示，保证按钮复制和右键复制的反馈一致；剪贴板不可用时给出错误提示，避免 unhandled rejection。
async function copyUserMessageText(text: string, copiedText: string, failedText: string) {
  if (!text.trim()) return;
  try {
    await navigator.clipboard.writeText(text);
    notifyCopied(copiedText);
  } catch {
    toast.error(failedText);
  }
}

interface UserMessageProps {
  msg: ChatMessage;
  convId?: number;
  // 显式传 index 而非闭包，让父组件的 onEdit / onResend 可以保持稳定引用，
  // 流式时 UserMessage 的 memo 才能真正跳过重渲染。
  index?: number;
  onEdit?: (index: number, msg: ChatMessage) => void;
  onResend?: (index: number, msg: ChatMessage) => void;
}

export const UserMessage = memo(function UserMessage({ msg, convId, index, onEdit, onResend }: UserMessageProps) {
  const compact = useCompact();
  const maxWidthClass = compact ? "max-w-[95%]" : "max-w-[85%]";
  const segments = parseMentionContent(msg.content);
  const attachments = useMemo(() => extractAttachmentsFromBlocks(msg.blocks), [msg.blocks]);
  const hasText = msg.content.trim().length > 0;
  const { t } = useTranslation();

  // 用户消息复制默认取整条内容，减少额外转换带来的偏差。
  const handleCopy = useCallback(() => {
    void copyUserMessageText(msg.content, t("ai.copied"), t("ai.copyFailed"));
  }, [msg.content, t]);

  // 右键复制优先保留当前选区，没有选区时回退到整条消息。
  const handleContextCopy = useCallback(() => {
    const selectedText = window.getSelection?.()?.toString().trim() ?? "";
    const copyText = selectedText && msg.content.includes(selectedText) ? selectedText : msg.content;
    void copyUserMessageText(copyText, t("ai.copied"), t("ai.copyFailed"));
  }, [msg.content, t]);

  const canEdit = !!onEdit && index != null;
  const handleEdit = useCallback(() => {
    if (onEdit && index != null) onEdit(index, msg);
  }, [onEdit, index, msg]);

  const canResend = !!onResend && index != null;
  const handleResend = useCallback(() => {
    if (onResend && index != null) onResend(index, msg);
  }, [onResend, index, msg]);

  return (
    <div className="flex flex-col items-end gap-1.5 group/user">
      <span className="text-xs font-semibold text-muted-foreground tracking-wide">You</span>
      {attachments.length > 0 && (
        <div className={maxWidthClass}>
          <MessageAttachmentList convId={convId ?? 0} attachments={attachments} />
        </div>
      )}
      {hasText && (
        <ContextMenu>
          <ContextMenuTrigger className={`block ${maxWidthClass}`}>
            <div
              className={`rounded-xl rounded-br-sm bg-primary px-3.5 py-2.5 text-primary-foreground text-left shadow-sm break-words whitespace-pre-wrap ${userMessageSelectionClass}`}
            >
              {segments.map((s, i) =>
                s.type === "text" ? (
                  <span key={i}>{s.text}</span>
                ) : (
                  <button
                    key={i}
                    type="button"
                    onClick={() => openMentionTarget(s.attrs)}
                    className="inline-flex items-center rounded bg-primary-foreground/20 px-1 py-0.5 text-xs font-medium hover:bg-primary-foreground/30 hover:underline cursor-pointer"
                  >
                    {s.text}
                  </button>
                )
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            {canResend && <ContextMenuItem onClick={handleResend}>{t("ai.resendMessage")}</ContextMenuItem>}
            {canEdit && <ContextMenuItem onClick={handleEdit}>{t("ai.editMessage")}</ContextMenuItem>}
            <ContextMenuItem onClick={handleContextCopy}>{t("action.copy")}</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
      <div className="flex items-center gap-2 min-h-[18px] pr-0.5">
        {canResend && (
          <button
            type="button"
            className="opacity-0 group-hover/user:opacity-100 transition-opacity text-muted-foreground/50 hover:text-primary"
            onClick={handleResend}
            title={t("ai.resendMessage")}
            aria-label={t("ai.resendMessage")}
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            className="opacity-0 group-hover/user:opacity-100 transition-opacity text-muted-foreground/50 hover:text-primary"
            onClick={handleEdit}
            title={t("ai.editMessage")}
            aria-label={t("ai.editMessage")}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
        {hasText && (
          <button
            type="button"
            className="opacity-0 group-hover/user:opacity-100 transition-opacity text-muted-foreground/50 hover:text-primary"
            onClick={handleCopy}
            title={t("action.copy")}
            aria-label={t("action.copy")}
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
});
