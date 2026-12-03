package system

import (
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/internal/service/command_review_svc"
)

func TestValidateCommandReviewTimeout(t *testing.T) {
	for _, ms := range []int{1000, 5000, 60000} {
		assert.NoError(t, validateCommandReviewTimeout(ms), ms)
	}
	for _, ms := range []int{0, 999, 60001} {
		assert.Error(t, validateCommandReviewTimeout(ms), ms)
	}
}

func TestNewCommandReviewStatus(t *testing.T) {
	assert.Equal(t, CommandReviewStatus{}, newCommandReviewStatus(command_review_svc.Status{}))

	at := time.UnixMilli(1700000000123)
	assert.Equal(t,
		CommandReviewStatus{LastFailReason: "timeout", LastFailAt: 1700000000123},
		newCommandReviewStatus(command_review_svc.Status{LastFailReason: "timeout", LastFailAt: at}))
}

func newCommandReviewTestSystem(t *testing.T) *System {
	t.Helper()
	s := New(t.Context(), SkillContent{})
	s.ctx = t.Context()
	return s
}

func TestGetCommandReviewSettings_DefaultsAndRoundTrip(t *testing.T) {
	initBootstrapForSystemTest(t)
	require.NoError(t, bootstrap.SaveConfig(&bootstrap.AppConfig{}))

	s := newCommandReviewTestSystem(t)
	got, err := s.GetCommandReviewSettings()
	require.NoError(t, err)
	assert.Equal(t, int(command_review_svc.DefaultTimeout.Milliseconds()), got.TimeoutMs)
	assert.Equal(t, int64(0), got.ProviderID)
	assert.Equal(t, "", got.Model)
	assert.Equal(t, "none", got.ReasoningEffort)
	assert.Equal(t, policy.SessionPermissionModeReadOnly, got.DefaultPermissionMode)
}

func TestSaveBuiltinCommandReviewerConfig(t *testing.T) {
	initBootstrapForSystemTest(t)
	oldRepo := ai_provider_repo.AIProvider()
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(oldRepo) })

	s := newCommandReviewTestSystem(t)

	t.Run("负数 ProviderID 被拒绝且不改配置", func(t *testing.T) {
		require.NoError(t, bootstrap.SaveConfig(&bootstrap.AppConfig{}))
		err := s.SaveBuiltinCommandReviewerConfig(-1, "gpt-4o", "low")
		assert.Error(t, err)
		assert.Equal(t, int64(0), bootstrap.GetConfig().CommandReviewProviderID)
	})

	t.Run("providerID=0 自动模式清空 model 并规整思考等级", func(t *testing.T) {
		require.NoError(t, bootstrap.SaveConfig(&bootstrap.AppConfig{
			CommandReviewProviderID: 2,
			CommandReviewModel:      "old-model",
		}))
		require.NoError(t, s.SaveBuiltinCommandReviewerConfig(0, "should-be-cleared", "max"))
		got, err := s.GetCommandReviewSettings()
		require.NoError(t, err)
		assert.Equal(t, int64(0), got.ProviderID)
		assert.Equal(t, "", got.Model)
		assert.Equal(t, "max", got.ReasoningEffort)

		require.NoError(t, s.SaveBuiltinCommandReviewerConfig(0, "ignored", ""))
		got, err = s.GetCommandReviewSettings()
		require.NoError(t, err)
		assert.Equal(t, "none", got.ReasoningEffort)
	})

	t.Run("providerID>0 校验 Provider 存在并按协议规整思考等级", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		mockRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(mockRepo)

		require.NoError(t, bootstrap.SaveConfig(&bootstrap.AppConfig{}))

		// OpenAI Provider 将 max 降级为 high
		mockRepo.EXPECT().Find(gomock.Any(), int64(5)).Return(&ai_provider_entity.AIProvider{
			ID:   5,
			Type: runner.ProtocolOpenAI,
		}, nil)
		require.NoError(t, s.SaveBuiltinCommandReviewerConfig(5, " gpt-4.1-mini ", "max"))
		got, err := s.GetCommandReviewSettings()
		require.NoError(t, err)
		assert.Equal(t, int64(5), got.ProviderID)
		assert.Equal(t, "gpt-4.1-mini", got.Model)
		assert.Equal(t, "high", got.ReasoningEffort)

		// Anthropic Provider 保留 max
		mockRepo.EXPECT().Find(gomock.Any(), int64(6)).Return(&ai_provider_entity.AIProvider{
			ID:   6,
			Type: runner.ProtocolAnthropic,
		}, nil)
		require.NoError(t, s.SaveBuiltinCommandReviewerConfig(6, "claude-sonnet-4-6", "max"))
		got, err = s.GetCommandReviewSettings()
		require.NoError(t, err)
		assert.Equal(t, int64(6), got.ProviderID)
		assert.Equal(t, "claude-sonnet-4-6", got.Model)
		assert.Equal(t, "max", got.ReasoningEffort)

		// 不存在的 Provider 返回错误且不覆盖既有配置
		mockRepo.EXPECT().Find(gomock.Any(), int64(99)).Return(nil, errors.New("not found"))
		assert.Error(t, s.SaveBuiltinCommandReviewerConfig(99, "bad", "low"))
		assert.Equal(t, int64(6), bootstrap.GetConfig().CommandReviewProviderID)
	})
}

func TestSaveDefaultAIPermissionMode(t *testing.T) {
	initBootstrapForSystemTest(t)
	require.NoError(t, bootstrap.SaveConfig(&bootstrap.AppConfig{}))
	s := newCommandReviewTestSystem(t)

	for _, mode := range []string{
		policy.SessionPermissionModeAsk,
		policy.SessionPermissionModeReadOnly,
		policy.SessionPermissionModeAssisted,
		policy.SessionPermissionModeAuto,
	} {
		require.NoError(t, s.SaveDefaultAIPermissionMode(mode))
		got, err := s.GetCommandReviewSettings()
		require.NoError(t, err)
		assert.Equal(t, mode, got.DefaultPermissionMode)
	}

	// 非法值被拒绝且保留原配置
	assert.Error(t, s.SaveDefaultAIPermissionMode("autopilot"))
	assert.Error(t, s.SaveDefaultAIPermissionMode(""))
	assert.Equal(t, policy.SessionPermissionModeAuto, bootstrap.DefaultAIPermissionMode())
}
