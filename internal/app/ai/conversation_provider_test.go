package ai

import (
	"context"
	"errors"
	"testing"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/model/entity/conversation_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/conversation_repo"
	"github.com/opskat/opskat/internal/repository/conversation_repo/mock_conversation_repo"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
	"gorm.io/gorm"
)

// TestAI_buildSendConfig 覆盖「按会话切换模型」(#246) 的 Provider 解析：会话选定的
// ProviderID 优先，缺省 / 缺失时回退全局激活 Provider。DecryptAPIKey 对空 APIKey 直接
// 返回 ("", nil)，因此这些用例无需初始化 credential_svc。
func TestAI_buildSendConfig(t *testing.T) {
	active := &ai_provider_entity.AIProvider{ID: 1, Type: "openai", Model: "gpt-4o"}
	newAI := func() *AI {
		return &AI{systemCfg: &runner.SystemConfig{
			ProviderEntity: active,
			APIKey:         "active-key",
			Cwd:            "/tmp/opskat-test",
		}}
	}

	t.Run("会话未指定 Provider(ID=0) 时用全局激活 Provider", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		// 注册一个无 EXPECT 的 mock：一旦被调用即测试失败，证明这条分支不查库。
		ai_provider_repo.RegisterAIProvider(mock_ai_provider_repo.NewMockAIProviderRepo(ctrl))

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 0})
		assert.Equal(t, int64(1), cfg.ProviderEntity.ID)
		assert.Equal(t, "gpt-4o", cfg.Model)
		assert.Equal(t, "active-key", cfg.APIKey)
	})

	t.Run("会话 Provider 与全局激活相同时不查库", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		ai_provider_repo.RegisterAIProvider(mock_ai_provider_repo.NewMockAIProviderRepo(ctrl))

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 1})
		assert.Equal(t, int64(1), cfg.ProviderEntity.ID)
		assert.Equal(t, "gpt-4o", cfg.Model)
	})

	t.Run("会话选定了另一个 Provider 时按其模型/密钥组装", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		mockRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(mockRepo)
		mockRepo.EXPECT().Find(gomock.Any(), int64(2)).
			Return(&ai_provider_entity.AIProvider{ID: 2, Type: "anthropic", Model: "claude-sonnet-5", APIKey: ""}, nil)

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 2})
		assert.Equal(t, int64(2), cfg.ProviderEntity.ID)
		assert.Equal(t, "claude-sonnet-5", cfg.Model)
		assert.Equal(t, "", cfg.APIKey)
	})

	t.Run("会话选定的 Provider 已删除时回退全局激活 Provider", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		mockRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(mockRepo)
		mockRepo.EXPECT().Find(gomock.Any(), int64(99)).Return(nil, errors.New("record not found"))

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 99})
		assert.Equal(t, int64(1), cfg.ProviderEntity.ID)
		assert.Equal(t, "gpt-4o", cfg.Model)
		assert.Equal(t, "active-key", cfg.APIKey)
	})

	t.Run("同 Provider 下会话指定了其他模型时覆盖默认模型", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		ai_provider_repo.RegisterAIProvider(mock_ai_provider_repo.NewMockAIProviderRepo(ctrl))

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{
			ID:         10,
			ProviderID: 1,
			Model:      "o3",
		})
		assert.Equal(t, int64(1), cfg.ProviderEntity.ID)
		assert.Equal(t, "o3", cfg.Model)
	})

	t.Run("跨 Provider 切换且指定具体模型时优先使用会话模型", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		mockRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(mockRepo)
		mockRepo.EXPECT().Find(gomock.Any(), int64(2)).
			Return(&ai_provider_entity.AIProvider{ID: 2, Type: "anthropic", Model: "claude-sonnet-5", APIKey: ""}, nil)

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{
			ID:         10,
			ProviderID: 2,
			Model:      "claude-opus-4-6",
		})
		assert.Equal(t, int64(2), cfg.ProviderEntity.ID)
		assert.Equal(t, "claude-opus-4-6", cfg.Model)
	})

	t.Run("Provider 已删除发生回退时不得继续使用旧会话的 conv.Model", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		mockRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(mockRepo)
		mockRepo.EXPECT().Find(gomock.Any(), int64(99)).Return(nil, errors.New("record not found"))

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{
			ID:         10,
			ProviderID: 99,
			Model:      "claude-opus-4-6",
		})
		assert.Equal(t, int64(1), cfg.ProviderEntity.ID)
		assert.Equal(t, "gpt-4o", cfg.Model)
	})

	t.Run("会话未绑定 Provider(ID=0) 回退全局时使用全局默认模型", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		ai_provider_repo.RegisterAIProvider(mock_ai_provider_repo.NewMockAIProviderRepo(ctrl))

		cfg := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{
			ID:         10,
			ProviderID: 0,
			Model:      "legacy-model",
		})
		assert.Equal(t, int64(1), cfg.ProviderEntity.ID)
		assert.Equal(t, "gpt-4o", cfg.Model)
	})

	t.Run("会话思考等级透传：空串保持兼容，none 显式关闭，档位显式开启", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		defer ctrl.Finish()
		ai_provider_repo.RegisterAIProvider(mock_ai_provider_repo.NewMockAIProviderRepo(ctrl))

		cfgEmpty := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 1, ReasoningEffort: ""})
		assert.Equal(t, "", cfgEmpty.ReasoningEffort)

		cfgNone := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 1, ReasoningEffort: "none"})
		assert.Equal(t, "none", cfgNone.ReasoningEffort)

		cfgHigh := newAI().buildSendConfig(context.Background(), &conversation_entity.Conversation{ID: 10, ProviderID: 1, ReasoningEffort: "high"})
		assert.Equal(t, "high", cfgHigh.ReasoningEffort)
	})
}

func TestAI_SetConversationModelAndProvider(t *testing.T) {
	oldProviderRepo := ai_provider_repo.AIProvider()
	oldConvRepo := conversation_repo.Conversation()
	t.Cleanup(func() {
		ai_provider_repo.RegisterAIProvider(oldProviderRepo)
		conversation_repo.RegisterConversation(oldConvRepo)
	})

	newAI := func() *AI {
		return &AI{
			ctx:  context.Background(),
			lang: providerTestLang{},
			systemCfg: &runner.SystemConfig{
				ProviderEntity: &ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI, Model: "gpt-4o"},
			},
		}
	}

	t.Run("指定 Provider 和具体模型时落盘该模型", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		provRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(provRepo)
		conversation_repo.RegisterConversation(convRepo)

		provRepo.EXPECT().Find(gomock.Any(), int64(2)).
			Return(&ai_provider_entity.AIProvider{ID: 2, Type: runner.ProtocolAnthropic, Model: "claude-sonnet-4-6"}, nil)
		convRepo.EXPECT().UpdateProvider(gomock.Any(), int64(10), int64(2), "claude-opus-4-6", gomock.Any()).Return(nil)

		require.NoError(t, newAI().SetConversationModel(10, 2, " claude-opus-4-6 "))
	})

	t.Run("model 为空时回退 Provider 默认模型，SetConversationProvider 保持兼容委托", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		provRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(provRepo)
		conversation_repo.RegisterConversation(convRepo)

		provRepo.EXPECT().Find(gomock.Any(), int64(2)).
			Return(&ai_provider_entity.AIProvider{ID: 2, Type: runner.ProtocolAnthropic, Model: "claude-sonnet-4-6"}, nil)
		convRepo.EXPECT().UpdateProvider(gomock.Any(), int64(10), int64(2), "claude-sonnet-4-6", gomock.Any()).Return(nil)

		require.NoError(t, newAI().SetConversationProvider(10, 2))
	})

	t.Run("会话不存在时返回友好错误", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		provRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(provRepo)
		conversation_repo.RegisterConversation(convRepo)

		provRepo.EXPECT().Find(gomock.Any(), int64(2)).
			Return(&ai_provider_entity.AIProvider{ID: 2, Type: runner.ProtocolOpenAI, Model: "gpt-4o"}, nil)
		convRepo.EXPECT().UpdateProvider(gomock.Any(), int64(404), int64(2), "gpt-4.1", gomock.Any()).Return(gorm.ErrRecordNotFound)

		err := newAI().SetConversationModel(404, 2, "gpt-4.1")
		require.ErrorContains(t, err, "会话不存在")
	})
}

func TestAI_SetConversationReasoningEffort(t *testing.T) {
	oldProviderRepo := ai_provider_repo.AIProvider()
	oldConvRepo := conversation_repo.Conversation()
	t.Cleanup(func() {
		ai_provider_repo.RegisterAIProvider(oldProviderRepo)
		conversation_repo.RegisterConversation(oldConvRepo)
	})

	newAI := func(active *ai_provider_entity.AIProvider) *AI {
		return &AI{
			ctx:  context.Background(),
			lang: providerTestLang{},
			systemCfg: &runner.SystemConfig{
				ProviderEntity: active,
			},
		}
	}

	t.Run("Anthropic 会话保留 max 档位", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		provRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(provRepo)
		conversation_repo.RegisterConversation(convRepo)

		convRepo.EXPECT().Find(gomock.Any(), int64(10)).
			Return(&conversation_entity.Conversation{ID: 10, ProviderID: 2, ProviderType: runner.ProtocolOpenAI}, nil)
		provRepo.EXPECT().Find(gomock.Any(), int64(2)).
			Return(&ai_provider_entity.AIProvider{ID: 2, Type: runner.ProtocolAnthropic}, nil)
		convRepo.EXPECT().UpdateReasoningEffort(gomock.Any(), int64(10), "max", gomock.Any()).Return(nil)

		a := newAI(&ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI})
		require.NoError(t, a.SetConversationReasoningEffort(10, "max"))
	})

	t.Run("OpenAI Responses 会话将 max 降级为 high，支持 xhigh", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		provRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(provRepo)
		conversation_repo.RegisterConversation(convRepo)

		convRepo.EXPECT().Find(gomock.Any(), int64(10)).
			Return(&conversation_entity.Conversation{ID: 10, ProviderID: 3}, nil).Times(2)
		provRepo.EXPECT().Find(gomock.Any(), int64(3)).
			Return(&ai_provider_entity.AIProvider{ID: 3, Type: runner.ProtocolOpenAIResponses}, nil).Times(2)
		convRepo.EXPECT().UpdateReasoningEffort(gomock.Any(), int64(10), "high", gomock.Any()).Return(nil)
		convRepo.EXPECT().UpdateReasoningEffort(gomock.Any(), int64(10), "xhigh", gomock.Any()).Return(nil)

		a := newAI(&ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolAnthropic})
		require.NoError(t, a.SetConversationReasoningEffort(10, "max"))
		require.NoError(t, a.SetConversationReasoningEffort(10, "xhigh"))
	})

	t.Run("空串/none/off/非法值归一为空时落盘 none 显式关闭", func(t *testing.T) {
		for _, input := range []string{"", "none", "off", "invalid"} {
			ctrl := gomock.NewController(t)
			provRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
			convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
			ai_provider_repo.RegisterAIProvider(provRepo)
			conversation_repo.RegisterConversation(convRepo)

			convRepo.EXPECT().Find(gomock.Any(), int64(10)).
				Return(&conversation_entity.Conversation{ID: 10, ProviderID: 1}, nil)
			convRepo.EXPECT().UpdateReasoningEffort(gomock.Any(), int64(10), "none", gomock.Any()).Return(nil)

			a := newAI(&ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI})
			require.NoError(t, a.SetConversationReasoningEffort(10, input), "input=%q", input)
			ctrl.Finish()
		}
	})

	t.Run("会话不存在时返回错误", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		conversation_repo.RegisterConversation(convRepo)

		convRepo.EXPECT().Find(gomock.Any(), int64(999)).Return(nil, gorm.ErrRecordNotFound)

		a := newAI(&ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI})
		err := a.SetConversationReasoningEffort(999, "high")
		require.ErrorContains(t, err, "会话不存在")
	})
}

func TestAI_SetConversationPermissionMode(t *testing.T) {
	oldConvRepo := conversation_repo.Conversation()
	t.Cleanup(func() {
		conversation_repo.RegisterConversation(oldConvRepo)
	})

	newAI := func() *AI {
		return &AI{
			ctx:  context.Background(),
			lang: providerTestLang{},
		}
	}

	t.Run("合法会话权限模式均能落盘", func(t *testing.T) {
		for _, mode := range []string{
			policy.SessionPermissionModeAsk,
			policy.SessionPermissionModeReadOnly,
			policy.SessionPermissionModeAssisted,
			policy.SessionPermissionModeAuto,
		} {
			ctrl := gomock.NewController(t)
			convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
			conversation_repo.RegisterConversation(convRepo)

			convRepo.EXPECT().UpdatePermissionMode(gomock.Any(), int64(10), mode, gomock.Any()).Return(nil)
			require.NoError(t, newAI().SetConversationPermissionMode(10, mode), "mode=%q", mode)
			ctrl.Finish()
		}
	})

	t.Run("非法权限模式直接报错不写库", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		// 不设置 EXPECT：任何写库调用都会触发失败。
		conversation_repo.RegisterConversation(mock_conversation_repo.NewMockConversationRepo(ctrl))

		for _, bad := range []string{"", "default", "autopilot", "yolo"} {
			assert.Error(t, newAI().SetConversationPermissionMode(10, bad), "bad=%q", bad)
		}
		ctrl.Finish()
	})

	t.Run("会话不存在时映射为友好错误", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		convRepo := mock_conversation_repo.NewMockConversationRepo(ctrl)
		conversation_repo.RegisterConversation(convRepo)

		convRepo.EXPECT().UpdatePermissionMode(gomock.Any(), int64(404), policy.SessionPermissionModeAssisted, gomock.Any()).
			Return(gorm.ErrRecordNotFound)

		err := newAI().SetConversationPermissionMode(404, policy.SessionPermissionModeAssisted)
		require.ErrorContains(t, err, "会话不存在")
		ctrl.Finish()
	})
}

func TestResolveSessionPermissionMode(t *testing.T) {
	// 会话已有权限模式优先
	assert.Equal(t, policy.SessionPermissionModeAuto, resolveSessionPermissionMode(
		&conversation_entity.Conversation{PermissionMode: policy.SessionPermissionModeAuto},
		runner.AIContext{PermissionMode: policy.SessionPermissionModeAsk},
	))

	// 会话落盘了非法旧值时 fail-closed 归一为 read_only
	assert.Equal(t, policy.SessionPermissionModeReadOnly, resolveSessionPermissionMode(
		&conversation_entity.Conversation{PermissionMode: "bogus"},
		runner.AIContext{PermissionMode: policy.SessionPermissionModeAuto},
	))

	// 老会话 PermissionMode 为空时采用前端传入的合法模式
	assert.Equal(t, policy.SessionPermissionModeAssisted, resolveSessionPermissionMode(
		&conversation_entity.Conversation{PermissionMode: ""},
		runner.AIContext{PermissionMode: policy.SessionPermissionModeAssisted},
	))

	// 会话与 aiCtx 都未提供合法模式时回退设置里的全局默认
	_, err := bootstrap.LoadConfig(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, bootstrap.UpdateConfig(func(c *bootstrap.AppConfig) {
		c.DefaultAIPermissionMode = policy.SessionPermissionModeAsk
	}))
	assert.Equal(t, policy.SessionPermissionModeAsk, resolveSessionPermissionMode(
		&conversation_entity.Conversation{},
		runner.AIContext{PermissionMode: "invalid"},
	))
}
