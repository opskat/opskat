package conversation_svc

import (
	"context"
	"crypto/rand"
	"os"
	"sync"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/model/entity/conversation_entity"
	"github.com/opskat/opskat/internal/pkg/dbutil"
	"github.com/opskat/opskat/internal/repository/conversation_repo"
)

// ConversationSvc 会话业务接口
type ConversationSvc interface {
	Create(ctx context.Context, conv *conversation_entity.Conversation) error
	List(ctx context.Context) ([]*conversation_entity.Conversation, error)
	Get(ctx context.Context, id int64) (*conversation_entity.Conversation, error)
	Update(ctx context.Context, conv *conversation_entity.Conversation) error
	EnsureExternalSessionID(ctx context.Context, conv *conversation_entity.Conversation) (string, error)
	UpdateTitle(ctx context.Context, id int64, title string) error
	UpdateProvider(ctx context.Context, id int64, providerID int64, model string) error
	UpdateReasoningEffort(ctx context.Context, id int64, reasoningEffort string) error
	UpdatePermissionMode(ctx context.Context, id int64, permissionMode string) error
	Delete(ctx context.Context, id int64) error

	// 消息持久化
	// SaveMessages 从 from 位置起替换消息（删除 sort_order >= from，再写入 msgs）。
	SaveMessages(ctx context.Context, conversationID int64, from int, msgs []*conversation_entity.Message) error
	LoadMessages(ctx context.Context, conversationID int64) ([]*conversation_entity.Message, error)
}

type conversationSvc struct {
	// saveLocks 为每个 conversationID 维护一把互斥锁。
	// SaveMessages 实现为 delete-tail + insert-tail，两个 IPC 并发调用时，
	// 若不加锁，后到的 delete 可能覆盖先到的 insert，导致数据丢失。
	// 此外，该锁也让 Save 调用按 IPC 到达顺序落盘，前端依赖这个顺序来保证
	// 「晚调度的快照覆盖早调度的快照」。
	saveLocks sync.Map // map[int64]*sync.Mutex
}

var defaultConversation = &conversationSvc{}

// Conversation 获取 ConversationSvc 实例
func Conversation() ConversationSvc {
	return defaultConversation
}

func (s *conversationSvc) Create(ctx context.Context, conv *conversation_entity.Conversation) error {
	if conv.ExternalSessionID == "" {
		conv.ExternalSessionID = newExternalSessionID()
	}
	now := time.Now().Unix()
	conv.Createtime = now
	conv.Updatetime = now
	conv.Status = conversation_entity.StatusActive

	return conversation_repo.Conversation().Create(ctx, conv)
}

func (s *conversationSvc) List(ctx context.Context) ([]*conversation_entity.Conversation, error) {
	return conversation_repo.Conversation().List(ctx)
}

func (s *conversationSvc) Get(ctx context.Context, id int64) (*conversation_entity.Conversation, error) {
	return conversation_repo.Conversation().Find(ctx, id)
}

func (s *conversationSvc) Update(ctx context.Context, conv *conversation_entity.Conversation) error {
	conv.Updatetime = time.Now().Unix()
	return conversation_repo.Conversation().Update(ctx, conv)
}

func (s *conversationSvc) UpdateTitle(ctx context.Context, id int64, title string) error {
	return conversation_repo.Conversation().UpdateTitle(ctx, id, title, time.Now().Unix())
}

// EnsureExternalSessionID 返回该会话的外部会话标识，迁移之前建立的老会话在这里补生成并落库。
// 补生成必须写回：否则每次重启都换一个标识，对端的会话亲和与 prompt cache 每次都从头开始。
func (s *conversationSvc) EnsureExternalSessionID(ctx context.Context, conv *conversation_entity.Conversation) (string, error) {
	if conv.ExternalSessionID != "" {
		return conv.ExternalSessionID, nil
	}
	conv.ExternalSessionID = newExternalSessionID()
	if err := s.Update(ctx, conv); err != nil {
		return "", err
	}
	return conv.ExternalSessionID, nil
}

// newExternalSessionID 生成一个随机标识（rand.Text 的 26 个 base32 字符）。
func newExternalSessionID() string {
	return rand.Text()
}

// UpdateProvider 按会话切换 Provider（模型），只改这条会话。
func (s *conversationSvc) UpdateProvider(ctx context.Context, id int64, providerID int64, model string) error {
	return conversation_repo.Conversation().UpdateProvider(ctx, id, providerID, model, time.Now().Unix())
}

// UpdateReasoningEffort 按会话切换思考等级，只改这条会话。
func (s *conversationSvc) UpdateReasoningEffort(ctx context.Context, id int64, reasoningEffort string) error {
	return conversation_repo.Conversation().UpdateReasoningEffort(ctx, id, reasoningEffort, time.Now().Unix())
}

// UpdatePermissionMode 按会话切换权限模式，只改这条会话。
func (s *conversationSvc) UpdatePermissionMode(ctx context.Context, id int64, permissionMode string) error {
	return conversation_repo.Conversation().UpdatePermissionMode(ctx, id, permissionMode, time.Now().Unix())
}

func (s *conversationSvc) Delete(ctx context.Context, id int64) error {
	// 获取会话信息以清理工作目录
	conv, err := conversation_repo.Conversation().Find(ctx, id)
	if err != nil {
		return err
	}

	// 软删除
	if err := conversation_repo.Conversation().Delete(ctx, id); err != nil {
		return err
	}

	// 删除消息
	if err := conversation_repo.Conversation().DeleteMessages(ctx, id); err != nil {
		logger.Default().Warn("delete conversation messages", zap.Int64("id", id), zap.Error(err))
	}

	// 清理 saveLocks，避免删除后的 conversationID 继续占用 mutex。
	s.saveLocks.Delete(id)

	// 清理工作目录
	if conv.WorkDir != "" {
		if err := os.RemoveAll(conv.WorkDir); err != nil {
			logger.Default().Warn("remove conversation work dir", zap.String("dir", conv.WorkDir), zap.Error(err))
		}
	}

	return nil
}

// SaveMessages 从 from 位置起替换会话消息：删除 sort_order >= from 的旧消息，再把 msgs
// 依次写到 from, from+1, ...。from = 0 即全量覆盖；新列表比旧列表短时，多出的旧消息随之删除。
func (s *conversationSvc) SaveMessages(ctx context.Context, conversationID int64, from int, msgs []*conversation_entity.Message) error {
	// 按 conversationID 加锁，串行化同一会话的 delete+insert，防止并发覆盖丢数据。
	lockI, _ := s.saveLocks.LoadOrStore(conversationID, &sync.Mutex{})
	lock := lockI.(*sync.Mutex)
	lock.Lock()
	defer lock.Unlock()

	// 设置排序和时间
	now := time.Now().Unix()
	for i, msg := range msgs {
		msg.ConversationID = conversationID
		msg.SortOrder = from + i
		msg.Createtime = now
	}
	// 删除与插入在同一事务内：插入失败时旧消息随事务回滚保留。
	return dbutil.WithTransaction(ctx, func(ctx context.Context) error {
		if err := conversation_repo.Conversation().DeleteMessagesFrom(ctx, conversationID, from); err != nil {
			return err
		}
		return conversation_repo.Conversation().CreateMessages(ctx, msgs)
	})
}

func (s *conversationSvc) LoadMessages(ctx context.Context, conversationID int64) ([]*conversation_entity.Message, error) {
	return conversation_repo.Conversation().ListMessages(ctx, conversationID)
}
