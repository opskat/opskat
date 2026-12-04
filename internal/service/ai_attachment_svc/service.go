package ai_attachment_svc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/bootstrap"
)

const (
	// KindImage 表示支持多模态视觉输入的图片附件（PNG/JPEG/GIF/WebP）。
	KindImage = "image"
	// KindText 表示可解析 UTF-8 文本/日志/配置类附件。
	KindText = "text"
	// KindFile 表示其它二进制或大文件附件（以磁盘路径交给 AI 按需读取）。
	KindFile = "file"

	// MaxAttachmentBytes 单个附件上限 10 MiB。
	MaxAttachmentBytes int64 = 10 * 1024 * 1024
	// MaxInlineTextBytes 小文本直接内联到用户消息体的上限 32 KiB；超出时改为提供磁盘路径。
	MaxInlineTextBytes int64 = 32 * 1024
	// MaxAttachmentsPerMessage 单条消息允许携带的附件数量上限。
	MaxAttachmentsPerMessage = 10

	draftsDirName = "drafts"
)

// AttachmentMeta 是附件落盘后的元信息（跨 IPC 与前端共享，不含二进制大字段）。
type AttachmentMeta struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	MimeType string `json:"mimeType"`
	Kind     string `json:"kind"` // "image" | "text" | "file"
	Size     int64  `json:"size"`
	Path     string `json:"path,omitempty"`
}

// AttachmentSvc 定义 AI 对话附件的存储与生命周期接口。
type AttachmentSvc interface {
	SaveBytes(ctx context.Context, convID int64, name, mimeHint string, data []byte) (*AttachmentMeta, error)
	SaveFromFile(ctx context.Context, convID int64, srcPath string) (*AttachmentMeta, error)
	PromoteDraft(ctx context.Context, convID int64, attachmentID string) (string, error)
	ReadBytes(ctx context.Context, convID int64, attachmentID string) ([]byte, string, string, error)
	ReadDataURL(ctx context.Context, convID int64, attachmentID string) (string, error)
	DeleteAttachment(ctx context.Context, convID int64, attachmentID string) error
	DeleteConversationDir(ctx context.Context, convID int64) error
	PruneStaleDrafts(ctx context.Context, maxAge time.Duration) int
}

var (
	attachmentMu  sync.RWMutex
	defaultAttach AttachmentSvc
)

// RegisterAttachment 注册全局 AI 附件服务实现（供测试或自定义初始化替换）。
func RegisterAttachment(svc AttachmentSvc) {
	attachmentMu.Lock()
	defer attachmentMu.Unlock()
	defaultAttach = svc
}

// Attachment 返回全局 AI 附件服务；未显式注册时按 ResolvedDataDir 懒构建默认实现。
func Attachment() AttachmentSvc {
	attachmentMu.RLock()
	svc := defaultAttach
	attachmentMu.RUnlock()
	if svc != nil {
		return svc
	}
	attachmentMu.Lock()
	defer attachmentMu.Unlock()
	if defaultAttach == nil {
		defaultAttach = NewService(func() string {
			return filepath.Join(bootstrap.ResolvedDataDir(), "attachments")
		})
	}
	return defaultAttach
}

type localAttachmentSvc struct {
	rootDirFn func() string
}

// NewService 创建一个基于指定根目录解析函数的本地附件服务。
func NewService(rootDirFn func() string) AttachmentSvc {
	return &localAttachmentSvc{rootDirFn: rootDirFn}
}

var (
	validAttachmentIDPattern = regexp.MustCompile(`^[a-f0-9]{24}(\.[a-z0-9]{1,10})?$`)
	safeExtPattern           = regexp.MustCompile(`^\.[a-z0-9]{1,10}$`)
)

var supportedImageMimes = map[string]string{
	"image/png":  ".png",
	"image/jpeg": ".jpg",
	"image/gif":  ".gif",
	"image/webp": ".webp",
}

var knownTextExtensions = map[string]string{
	".txt":        "text/plain",
	".log":        "text/plain",
	".md":         "text/markdown",
	".markdown":   "text/markdown",
	".json":       "application/json",
	".jsonl":      "application/x-ndjson",
	".yaml":       "application/yaml",
	".yml":        "application/yaml",
	".toml":       "application/toml",
	".ini":        "text/plain",
	".conf":       "text/plain",
	".cfg":        "text/plain",
	".env":        "text/plain",
	".xml":        "application/xml",
	".csv":        "text/csv",
	".tsv":        "text/tab-separated-values",
	".sql":        "application/sql",
	".sh":         "text/x-shellscript",
	".bash":       "text/x-shellscript",
	".zsh":        "text/x-shellscript",
	".ps1":        "text/plain",
	".py":         "text/x-python",
	".go":         "text/x-go",
	".ts":         "text/typescript",
	".tsx":        "text/typescript",
	".js":         "text/javascript",
	".jsx":        "text/javascript",
	".java":       "text/x-java-source",
	".rs":         "text/x-rust",
	".c":          "text/x-c",
	".h":          "text/x-c",
	".cpp":        "text/x-c++",
	".hpp":        "text/x-c++",
	".css":        "text/css",
	".html":       "text/html",
	".htm":        "text/html",
	".dockerfile": "text/plain",
	".tf":         "text/plain",
	".hcl":        "text/plain",
	".properties": "text/plain",
}

func (s *localAttachmentSvc) rootDir() string {
	return s.rootDirFn()
}

func (s *localAttachmentSvc) scopeDir(convID int64) string {
	if convID > 0 {
		return filepath.Join(s.rootDir(), "conv_"+strconv.FormatInt(convID, 10))
	}
	return filepath.Join(s.rootDir(), draftsDirName)
}

func validateAttachmentID(id string) error {
	if !validAttachmentIDPattern.MatchString(id) {
		return fmt.Errorf("无效的附件 ID: %q", id)
	}
	return nil
}

func sanitizeDisplayName(name, fallbackExt string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed != "" {
		// 同时兼容 Windows / POSIX 分隔符，剥离任何路径段只留文件名。
		trimmed = strings.ReplaceAll(trimmed, "\\", "/")
		if idx := strings.LastIndex(trimmed, "/"); idx >= 0 {
			trimmed = trimmed[idx+1:]
		}
		trimmed = strings.TrimSpace(trimmed)
	}
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		if fallbackExt != "" {
			return "attachment" + fallbackExt
		}
		return "attachment"
	}
	return trimmed
}

func classifyAttachment(name, mimeHint string, data []byte) (kind, detectedMime, safeExt string) {
	sniffed := strings.TrimSpace(strings.Split(http.DetectContentType(data), ";")[0])
	normalizedHint := strings.TrimSpace(strings.Split(strings.ToLower(mimeHint), ";")[0])
	ext := strings.ToLower(filepath.Ext(name))
	if !safeExtPattern.MatchString(ext) {
		ext = ""
	}

	if canonicalExt, ok := supportedImageMimes[sniffed]; ok {
		if ext == "" {
			ext = canonicalExt
		}
		return KindImage, sniffed, ext
	}

	if len(data) > 0 && bytes.IndexByte(data, 0) == -1 && utf8.Valid(data) {
		if textMime, ok := knownTextExtensions[ext]; ok {
			return KindText, textMime, ext
		}
		if strings.HasPrefix(sniffed, "text/") || sniffed == "application/json" || sniffed == "application/xml" {
			return KindText, sniffed, ext
		}
		if strings.HasPrefix(normalizedHint, "text/") || normalizedHint == "application/json" || normalizedHint == "application/yaml" {
			return KindText, normalizedHint, ext
		}
	}

	resolvedMime := sniffed
	if resolvedMime == "" || resolvedMime == "application/octet-stream" {
		if normalizedHint != "" {
			resolvedMime = normalizedHint
		} else if ext != "" {
			if byExt := strings.TrimSpace(strings.Split(mime.TypeByExtension(ext), ";")[0]); byExt != "" {
				resolvedMime = byExt
			}
		}
	}
	if resolvedMime == "" {
		resolvedMime = "application/octet-stream"
	}
	return KindFile, resolvedMime, ext
}

func newAttachmentID(ext string) (string, error) {
	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("生成附件 ID 失败: %w", err)
	}
	id := hex.EncodeToString(raw[:])
	if safeExtPattern.MatchString(ext) {
		id += ext
	}
	return id, nil
}

func (s *localAttachmentSvc) SaveBytes(ctx context.Context, convID int64, name, mimeHint string, data []byte) (*AttachmentMeta, error) {
	if len(data) == 0 {
		return nil, fmt.Errorf("附件内容为空")
	}
	if int64(len(data)) > MaxAttachmentBytes {
		return nil, fmt.Errorf("附件大小超出限制（最大 %d MB）", MaxAttachmentBytes/(1024*1024))
	}

	kind, mimeType, ext := classifyAttachment(name, mimeHint, data)
	displayName := sanitizeDisplayName(name, ext)
	id, err := newAttachmentID(ext)
	if err != nil {
		return nil, err
	}

	dir := s.scopeDir(convID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("创建附件目录失败: %w", err)
	}
	target := filepath.Join(dir, id)
	if err := os.WriteFile(target, data, 0o600); err != nil {
		return nil, fmt.Errorf("保存附件失败: %w", err)
	}

	logger.Ctx(ctx).Info("ai attachment saved",
		zap.Int64("conv_id", convID),
		zap.String("attachment_id", id),
		zap.String("kind", kind),
		zap.String("mime_type", mimeType),
		zap.Int("size", len(data)),
	)

	return &AttachmentMeta{
		ID:       id,
		Name:     displayName,
		MimeType: mimeType,
		Kind:     kind,
		Size:     int64(len(data)),
		Path:     target,
	}, nil
}

func (s *localAttachmentSvc) SaveFromFile(ctx context.Context, convID int64, srcPath string) (*AttachmentMeta, error) {
	cleaned := strings.TrimSpace(srcPath)
	if cleaned == "" {
		return nil, fmt.Errorf("文件路径为空")
	}
	info, err := os.Stat(cleaned)
	if err != nil {
		return nil, fmt.Errorf("读取文件信息失败: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("不支持附加目录: %s", filepath.Base(cleaned))
	}
	if info.Size() == 0 {
		return nil, fmt.Errorf("附件内容为空: %s", filepath.Base(cleaned))
	}
	if info.Size() > MaxAttachmentBytes {
		return nil, fmt.Errorf("附件 %s 大小超出限制（最大 %d MB）", filepath.Base(cleaned), MaxAttachmentBytes/(1024*1024))
	}

	f, err := os.Open(cleaned) //nolint:gosec // path comes from user-initiated file dialog or drag-and-drop.
	if err != nil {
		return nil, fmt.Errorf("打开附件失败: %w", err)
	}
	defer func() { _ = f.Close() }()

	data, err := io.ReadAll(io.LimitReader(f, MaxAttachmentBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取附件失败: %w", err)
	}
	if int64(len(data)) > MaxAttachmentBytes {
		return nil, fmt.Errorf("附件 %s 大小超出限制（最大 %d MB）", filepath.Base(cleaned), MaxAttachmentBytes/(1024*1024))
	}
	return s.SaveBytes(ctx, convID, filepath.Base(cleaned), "", data)
}

func (s *localAttachmentSvc) PromoteDraft(ctx context.Context, convID int64, attachmentID string) (string, error) {
	if convID <= 0 {
		return "", fmt.Errorf("无效会话 ID: %d", convID)
	}
	if err := validateAttachmentID(attachmentID); err != nil {
		return "", err
	}

	convDir := s.scopeDir(convID)
	dst := filepath.Join(convDir, attachmentID)
	if _, err := os.Stat(dst); err == nil {
		return dst, nil
	}

	src := filepath.Join(s.scopeDir(0), attachmentID)
	if _, err := os.Stat(src); err != nil {
		return "", fmt.Errorf("找不到附件 %s: %w", attachmentID, err)
	}
	if err := os.MkdirAll(convDir, 0o700); err != nil {
		return "", fmt.Errorf("创建会话附件目录失败: %w", err)
	}
	if err := os.Rename(src, dst); err != nil {
		// 跨挂载点兜底：复制后再删源文件。
		data, readErr := os.ReadFile(src) //nolint:gosec // src is validated under drafts directory.
		if readErr != nil {
			return "", fmt.Errorf("转移附件失败: %w", readErr)
		}
		if writeErr := os.WriteFile(dst, data, 0o600); writeErr != nil {
			return "", fmt.Errorf("写入会话附件失败: %w", writeErr)
		}
		_ = os.Remove(src)
	}
	logger.Ctx(ctx).Debug("ai attachment promoted to conversation",
		zap.Int64("conv_id", convID),
		zap.String("attachment_id", attachmentID),
	)
	return dst, nil
}

func (s *localAttachmentSvc) resolveReadablePath(convID int64, attachmentID string) (string, error) {
	if err := validateAttachmentID(attachmentID); err != nil {
		return "", err
	}
	if convID > 0 {
		convPath := filepath.Join(s.scopeDir(convID), attachmentID)
		if _, err := os.Stat(convPath); err == nil {
			return convPath, nil
		}
	}
	draftPath := filepath.Join(s.scopeDir(0), attachmentID)
	if _, err := os.Stat(draftPath); err == nil {
		return draftPath, nil
	}
	return "", os.ErrNotExist
}

func (s *localAttachmentSvc) ReadBytes(_ context.Context, convID int64, attachmentID string) ([]byte, string, string, error) {
	p, err := s.resolveReadablePath(convID, attachmentID)
	if err != nil {
		return nil, "", "", err
	}
	data, err := os.ReadFile(p) //nolint:gosec // p is resolved inside app attachment directory with validated ID.
	if err != nil {
		return nil, "", "", err
	}
	_, mimeType, _ := classifyAttachment(attachmentID, "", data)
	return data, mimeType, p, nil
}

func (s *localAttachmentSvc) ReadDataURL(ctx context.Context, convID int64, attachmentID string) (string, error) {
	data, mimeType, _, err := s.ReadBytes(ctx, convID, attachmentID)
	if err != nil {
		return "", err
	}
	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

func (s *localAttachmentSvc) DeleteAttachment(ctx context.Context, convID int64, attachmentID string) error {
	if err := validateAttachmentID(attachmentID); err != nil {
		return err
	}
	removed := false
	if convID > 0 {
		if err := os.Remove(filepath.Join(s.scopeDir(convID), attachmentID)); err == nil {
			removed = true
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := os.Remove(filepath.Join(s.scopeDir(0), attachmentID)); err == nil {
		removed = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if removed {
		logger.Ctx(ctx).Debug("ai attachment deleted",
			zap.Int64("conv_id", convID),
			zap.String("attachment_id", attachmentID),
		)
	}
	return nil
}

func (s *localAttachmentSvc) DeleteConversationDir(ctx context.Context, convID int64) error {
	if convID <= 0 {
		return nil
	}
	dir := s.scopeDir(convID)
	if err := os.RemoveAll(dir); err != nil {
		logger.Ctx(ctx).Warn("delete conversation attachment dir failed",
			zap.Int64("conv_id", convID),
			zap.Error(err),
		)
		return err
	}
	return nil
}

func (s *localAttachmentSvc) PruneStaleDrafts(ctx context.Context, maxAge time.Duration) int {
	if maxAge <= 0 {
		return 0
	}
	dir := s.scopeDir(0)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	cutoff := time.Now().Add(-maxAge)
	removed := 0
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, entry.Name())); err == nil {
			removed++
		}
	}
	if removed > 0 {
		logger.Ctx(ctx).Info("pruned stale ai draft attachments", zap.Int("removed", removed))
	}
	return removed
}
