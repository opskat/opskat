import { memo, useEffect, useState } from "react";
import { File as FileIcon, FileText, Image as ImageIcon, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@opskat/ui";
import {
  formatAttachmentSize,
  getCachedAttachmentDataURL,
  loadAttachmentDataURL,
  type ChatAttachment,
} from "@/lib/aiAttachments";

function useAttachmentPreviewUrl(convId: number, att: ChatAttachment): string | null {
  const directUrl = att.kind === "image" ? (att.previewUrl ?? getCachedAttachmentDataURL(att.id) ?? null) : null;
  const [loaded, setLoaded] = useState<{ id: string; url: string } | null>(null);

  useEffect(() => {
    if (att.kind !== "image" || directUrl) return;
    let cancelled = false;
    void loadAttachmentDataURL(convId, att.id).then((url) => {
      if (!cancelled && url) {
        setLoaded({ id: att.id, url });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [att.id, att.kind, convId, directUrl]);

  if (att.kind !== "image") return null;
  return directUrl ?? (loaded?.id === att.id ? loaded.url : null);
}

interface ImagePreviewModalProps {
  preview: { name: string; size: number; url: string } | null;
  onClose: () => void;
}

function ImagePreviewModal({ preview, onClose }: ImagePreviewModalProps) {
  return (
    <Dialog open={preview !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl p-4">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm font-medium truncate pr-6">
            <span className="truncate">{preview?.name}</span>
            {preview && (
              <span className="shrink-0 text-xs font-normal text-muted-foreground">
                {formatAttachmentSize(preview.size)}
              </span>
            )}
          </DialogTitle>
        </DialogHeader>
        {preview && (
          <div className="flex max-h-[70vh] items-center justify-center overflow-auto rounded-md bg-muted/30 p-2">
            <img
              src={preview.url}
              alt={preview.name}
              className="max-h-[66vh] max-w-full rounded object-contain"
              data-testid="attachment-lightbox-image"
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

interface ComposerAttachmentItemProps {
  convId: number;
  att: ChatAttachment;
  onRemove: (id: string) => void;
  onPreview: (preview: { name: string; size: number; url: string }) => void;
}

const ComposerAttachmentItem = memo(function ComposerAttachmentItem({
  convId,
  att,
  onRemove,
  onPreview,
}: ComposerAttachmentItemProps) {
  const { t } = useTranslation();
  const previewUrl = useAttachmentPreviewUrl(convId, att);

  if (att.kind === "image") {
    return (
      <div
        data-testid={`composer-attachment-${att.id}`}
        className="group relative h-12 w-12 shrink-0 overflow-hidden rounded-lg border border-border bg-muted/40"
        title={`${att.name} (${formatAttachmentSize(att.size)})`}
      >
        {previewUrl ? (
          <button
            type="button"
            className="block h-full w-full cursor-pointer"
            onClick={() => onPreview({ name: att.name, size: att.size, url: previewUrl })}
            aria-label={t("ai.attachments.previewImage")}
          >
            <img src={previewUrl} alt={att.name} className="h-full w-full object-cover" />
          </button>
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted-foreground">
            <ImageIcon className="h-4 w-4" />
          </div>
        )}
        <button
          type="button"
          data-testid={`remove-attachment-${att.id}`}
          onClick={() => onRemove(att.id)}
          title={t("ai.attachments.remove")}
          aria-label={t("ai.attachments.remove")}
          className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-background/85 text-foreground shadow-sm transition-opacity hover:bg-destructive hover:text-destructive-foreground"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      </div>
    );
  }

  const Icon = att.kind === "text" ? FileText : FileIcon;
  return (
    <div
      data-testid={`composer-attachment-${att.id}`}
      className="inline-flex max-w-[200px] items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2 py-1 text-xs"
      title={`${att.name} (${formatAttachmentSize(att.size)})`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-foreground">{att.name}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground">{formatAttachmentSize(att.size)}</span>
      <button
        type="button"
        data-testid={`remove-attachment-${att.id}`}
        onClick={() => onRemove(att.id)}
        title={t("ai.attachments.remove")}
        aria-label={t("ai.attachments.remove")}
        className="ml-0.5 shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
});

export interface ComposerAttachmentBarProps {
  convId: number;
  attachments: ChatAttachment[];
  onRemove: (id: string) => void;
}

export const ComposerAttachmentBar = memo(function ComposerAttachmentBar({
  convId,
  attachments,
  onRemove,
}: ComposerAttachmentBarProps) {
  const [preview, setPreview] = useState<{ name: string; size: number; url: string } | null>(null);

  if (attachments.length === 0) return null;

  return (
    <>
      <div
        data-testid="ai-composer-attachments"
        className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-muted/15 px-3 py-2"
      >
        {attachments.map((att) => (
          <ComposerAttachmentItem key={att.id} convId={convId} att={att} onRemove={onRemove} onPreview={setPreview} />
        ))}
      </div>
      <ImagePreviewModal preview={preview} onClose={() => setPreview(null)} />
    </>
  );
});

interface MessageAttachmentItemProps {
  convId: number;
  att: ChatAttachment;
  onPreview: (preview: { name: string; size: number; url: string }) => void;
}

const MessageAttachmentItem = memo(function MessageAttachmentItem({
  convId,
  att,
  onPreview,
}: MessageAttachmentItemProps) {
  const { t } = useTranslation();
  const previewUrl = useAttachmentPreviewUrl(convId, att);

  if (att.kind === "image") {
    return (
      <div
        data-testid={`message-attachment-${att.id}`}
        className="overflow-hidden rounded-lg border border-border/70 bg-muted/30"
        title={`${att.name} (${formatAttachmentSize(att.size)})`}
      >
        {previewUrl ? (
          <button
            type="button"
            className="block cursor-pointer"
            onClick={() => onPreview({ name: att.name, size: att.size, url: previewUrl })}
            aria-label={t("ai.attachments.previewImage")}
          >
            <img src={previewUrl} alt={att.name} className="max-h-32 max-w-[180px] object-cover" />
          </button>
        ) : (
          <div className="flex h-16 w-20 flex-col items-center justify-center gap-1 px-2 text-[11px] text-muted-foreground">
            <ImageIcon className="h-4 w-4" />
            <span className="max-w-full truncate">{att.name}</span>
          </div>
        )}
      </div>
    );
  }

  const Icon = att.kind === "text" ? FileText : FileIcon;
  return (
    <div
      data-testid={`message-attachment-${att.id}`}
      className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1 text-xs text-foreground"
      title={`${att.name} (${formatAttachmentSize(att.size)})`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{att.name}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground">{formatAttachmentSize(att.size)}</span>
    </div>
  );
});

export interface MessageAttachmentListProps {
  convId: number;
  attachments: ChatAttachment[];
}

export const MessageAttachmentList = memo(function MessageAttachmentList({
  convId,
  attachments,
}: MessageAttachmentListProps) {
  const [preview, setPreview] = useState<{ name: string; size: number; url: string } | null>(null);

  if (attachments.length === 0) return null;

  return (
    <>
      <div data-testid="user-message-attachments" className="flex flex-wrap items-end justify-end gap-1.5">
        {attachments.map((att) => (
          <MessageAttachmentItem key={att.id} convId={convId} att={att} onPreview={setPreview} />
        ))}
      </div>
      <ImagePreviewModal preview={preview} onClose={() => setPreview(null)} />
    </>
  );
});
