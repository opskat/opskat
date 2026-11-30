package import_svc

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sync"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"
)

// ImportSession 单次预览缓存的导入会话快照
type ImportSession struct {
	ID       string
	SourceID string
	Files    []SourceFile
}

// PreviewEnvelope 统一预览返回信封（带会话 ID 与导入源 ID，消除二次弹文件框）
type PreviewEnvelope struct {
	SessionID string         `json:"sessionId"`
	SourceID  string         `json:"sourceId"`
	Preview   *PreviewResult `json:"preview"`
}

// ImportSessionStore 单槽导入会话存储。
// 同时只存在一个导入向导弹窗，新预览自动替换旧槽位，内存恒定且天然避免泄漏。
type ImportSessionStore struct {
	mu      sync.Mutex
	current *ImportSession
}

// NewImportSessionStore 创建一个新的单槽导入会话存储。
func NewImportSessionStore() *ImportSessionStore {
	return &ImportSessionStore{}
}

// Put 写入新会话（覆盖旧槽位）并返回会话 ID。
func (s *ImportSessionStore) Put(sourceID string, files []SourceFile) (string, error) {
	id, err := newImportSessionID()
	if err != nil {
		return "", err
	}
	cloned := cloneSourceFiles(files)
	s.mu.Lock()
	s.current = &ImportSession{
		ID:       id,
		SourceID: sourceID,
		Files:    cloned,
	}
	s.mu.Unlock()
	return id, nil
}

// Get 按 sessionID 获取会话快照；ID 为空或不匹配时返回 false。
func (s *ImportSessionStore) Get(sessionID string) (ImportSession, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sessionID == "" || s.current == nil || s.current.ID != sessionID {
		return ImportSession{}, false
	}
	return ImportSession{
		ID:       s.current.ID,
		SourceID: s.current.SourceID,
		Files:    cloneSourceFiles(s.current.Files),
	}, true
}

// Delete 仅当当前槽位 ID 匹配时清空会话，避免过期请求误删新会话。
func (s *ImportSessionStore) Delete(sessionID string) {
	s.mu.Lock()
	if s.current != nil && s.current.ID == sessionID {
		s.current = nil
	}
	s.mu.Unlock()
}

var defaultSessionStore = NewImportSessionStore()

// PreviewSource 解析指定导入源的文件，返回预览结果并写入统一单槽会话（不写数据库）。
func PreviewSource(ctx context.Context, sourceID string, files []SourceFile) (*PreviewEnvelope, error) {
	log := logger.Ctx(ctx)
	log.Info("import preview start",
		zap.String("sourceID", sourceID),
		zap.Int("fileCount", len(files)))

	imp, ok := GetImporter(sourceID)
	if !ok {
		err := fmt.Errorf("未知的导入源: %s", sourceID)
		log.Error("import preview failed", zap.String("sourceID", sourceID), zap.Error(err))
		return nil, err
	}

	preview, err := previewImporter(ctx, imp, files)
	if err != nil {
		log.Error("import preview failed", zap.String("sourceID", sourceID), zap.Error(err))
		return nil, err
	}

	sessionID, err := defaultSessionStore.Put(sourceID, files)
	if err != nil {
		log.Error("import preview session create failed", zap.String("sourceID", sourceID), zap.Error(err))
		return nil, err
	}

	log.Info("import preview end",
		zap.String("sourceID", sourceID),
		zap.String("sessionID", sessionID),
		zap.Int("itemCount", len(preview.Items)),
		zap.Int("groupCount", len(preview.Groups)))

	return &PreviewEnvelope{
		SessionID: sessionID,
		SourceID:  sourceID,
		Preview:   preview,
	}, nil
}

// ExecuteSession 执行已预览会话的资产导入，成功后自动释放会话；
// 失败（例如 Tabby vault 口令错误）保留会话以便用户修正后重试。
func ExecuteSession(ctx context.Context, sessionID string, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	sess, ok := defaultSessionStore.Get(sessionID)
	if !ok {
		return nil, fmt.Errorf("导入会话不存在或已过期，请重新选择文件预览")
	}

	imp, ok := GetImporter(sess.SourceID)
	if !ok {
		return nil, fmt.Errorf("未知的导入源: %s", sess.SourceID)
	}

	policy, err := resolveConflictPolicy(opts)
	if err != nil {
		return nil, err
	}

	log := logger.Ctx(ctx)
	log.Info("import execute start",
		zap.String("sourceID", sess.SourceID),
		zap.String("sessionID", sessionID),
		zap.Int("selected", len(selectedIndexes)),
		zap.String("conflictPolicy", policy),
		zap.Int64("targetGroupID", opts.TargetGroupID))

	result, err := executeImporter(ctx, imp, sess.Files, selectedIndexes, opts)
	if err != nil {
		log.Error("import execute failed",
			zap.String("sourceID", sess.SourceID),
			zap.String("sessionID", sessionID),
			zap.Error(err))
		return nil, err
	}

	defaultSessionStore.Delete(sessionID)
	log.Info("import execute end",
		zap.String("sourceID", sess.SourceID),
		zap.String("sessionID", sessionID),
		zap.Int("total", result.Total),
		zap.Int("success", result.Success),
		zap.Int("skipped", result.Skipped),
		zap.Int("failed", result.Failed))

	return result, nil
}

// CancelSession 在用户关闭向导或取消导入时立即释放单槽会话内存。
func CancelSession(sessionID string) {
	defaultSessionStore.Delete(sessionID)
}

func cloneSourceFiles(files []SourceFile) []SourceFile {
	if len(files) == 0 {
		return nil
	}
	out := make([]SourceFile, len(files))
	for i, f := range files {
		buf := make([]byte, len(f.Content))
		copy(buf, f.Content)
		out[i] = SourceFile{
			Name:    f.Name,
			Content: buf,
		}
	}
	return out
}

func newImportSessionID() (string, error) {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", fmt.Errorf("生成导入会话失败: %w", err)
	}
	return hex.EncodeToString(bytes[:]), nil
}
