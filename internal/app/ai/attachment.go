package ai

import (
	"context"
	"encoding/base64"
	"fmt"
	"strings"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/app/i18n"
	"github.com/opskat/opskat/internal/service/ai_attachment_svc"
)

// UploadAIAttachment 接收前端粘贴或拖拽传来的 base64/dataURL 内容并落盘到隔离附件目录。
func (a *AI) UploadAIAttachment(convID int64, name, mimeType, base64Data string) (*ai_attachment_svc.AttachmentMeta, error) {
	ctx := i18n.Ctx(a.ctx, a.lang.Lang())
	raw := strings.TrimSpace(base64Data)
	if raw == "" {
		return nil, fmt.Errorf("附件内容为空")
	}
	if rest, ok := strings.CutPrefix(raw, "data:"); ok {
		if comma := strings.IndexByte(rest, ','); comma > 0 {
			header := rest[:comma]
			if mimeType == "" {
				if semi := strings.IndexByte(header, ';'); semi > 0 {
					mimeType = header[:semi]
				} else {
					mimeType = header
				}
			}
			raw = rest[comma+1:]
		}
	}
	// 先按 base64 编码后长度做快速边界校验，避免超大数据块浪费内存解码。
	if int64(base64.StdEncoding.DecodedLen(len(raw))) > ai_attachment_svc.MaxAttachmentBytes+4 {
		return nil, fmt.Errorf("附件大小超出限制（最大 %d MB）", ai_attachment_svc.MaxAttachmentBytes/(1024*1024))
	}
	data, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return nil, fmt.Errorf("解码附件数据失败: %w", err)
	}
	return ai_attachment_svc.Attachment().SaveBytes(ctx, convID, name, mimeType, data)
}

// ImportAIAttachmentPaths 把本地文件路径批量导入附件目录（供原生文件拖拽调用）。
func (a *AI) ImportAIAttachmentPaths(convID int64, paths []string) ([]*ai_attachment_svc.AttachmentMeta, error) {
	ctx := i18n.Ctx(a.ctx, a.lang.Lang())
	if len(paths) == 0 {
		return []*ai_attachment_svc.AttachmentMeta{}, nil
	}
	if len(paths) > ai_attachment_svc.MaxAttachmentsPerMessage {
		return nil, fmt.Errorf("单次最多添加 %d 个附件", ai_attachment_svc.MaxAttachmentsPerMessage)
	}
	svc := ai_attachment_svc.Attachment()
	out := make([]*ai_attachment_svc.AttachmentMeta, 0, len(paths))
	for _, p := range paths {
		meta, err := svc.SaveFromFile(ctx, convID, p)
		if err != nil {
			return nil, err
		}
		out = append(out, meta)
	}
	return out, nil
}

// ReadAIAttachmentDataURL 读取附件并返回 data:<mime>;base64,... 字符串，供前端渲染缩略图与大图预览。
func (a *AI) ReadAIAttachmentDataURL(convID int64, attachmentID string) (string, error) {
	ctx := i18n.Ctx(a.ctx, a.lang.Lang())
	return ai_attachment_svc.Attachment().ReadDataURL(ctx, convID, attachmentID)
}

// DeleteAIAttachment 删除尚未发送或指定会话下的单个附件文件。
func (a *AI) DeleteAIAttachment(convID int64, attachmentID string) error {
	ctx := i18n.Ctx(a.ctx, a.lang.Lang())
	return ai_attachment_svc.Attachment().DeleteAttachment(ctx, convID, attachmentID)
}

// hydrateMessageAttachments 在发往 LLM 之前，把用户消息引用的草稿附件晋升至 conv_<convID> 目录，
// 并从磁盘回填图片二进制 / 小文本内联正文 / 大文件磁盘路径。
func hydrateMessageAttachments(ctx context.Context, convID int64, messages []runner.Message) ([]runner.Message, error) {
	hasAny := false
	for i := range messages {
		if len(messages[i].Attachments) > 0 {
			hasAny = true
			break
		}
	}
	if !hasAny {
		return messages, nil
	}

	svc := ai_attachment_svc.Attachment()
	hydrated := make([]runner.Message, len(messages))
	copy(hydrated, messages)

	for i := range hydrated {
		atts := hydrated[i].Attachments
		if len(atts) == 0 {
			continue
		}
		if len(atts) > ai_attachment_svc.MaxAttachmentsPerMessage {
			return nil, fmt.Errorf("单条消息最多携带 %d 个附件", ai_attachment_svc.MaxAttachmentsPerMessage)
		}
		resolved := make([]runner.Attachment, len(atts))
		for j, att := range atts {
			resolved[j] = att
			if convID > 0 {
				if promotedPath, err := svc.PromoteDraft(ctx, convID, att.ID); err == nil && promotedPath != "" {
					resolved[j].Path = promotedPath
				}
			}
			data, detectedMime, absPath, err := svc.ReadBytes(ctx, convID, att.ID)
			if err != nil {
				logger.Ctx(ctx).Warn("ai attachment missing on disk during send",
					zap.Int64("conv_id", convID),
					zap.String("attachment_id", att.ID),
					zap.Error(err),
				)
				resolved[j].Path = ""
				continue
			}
			resolved[j].Path = absPath
			resolved[j].Size = int64(len(data))
			if detectedMime != "" {
				resolved[j].MimeType = detectedMime
			}
			switch att.Kind {
			case ai_attachment_svc.KindImage:
				if strings.HasPrefix(detectedMime, "image/") {
					resolved[j].Data = data
				}
			case ai_attachment_svc.KindText:
				if int64(len(data)) <= ai_attachment_svc.MaxInlineTextBytes {
					resolved[j].InlineText = string(data)
				}
			}
		}
		hydrated[i].Attachments = resolved
	}
	return hydrated, nil
}
