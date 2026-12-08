package system

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/model/entity/policy"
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
	// 应用启动时总会注册审核服务（bootstrap.registerCommandReview）；读设置要用它的状态。
	orig := command_review_svc.Default()
	command_review_svc.Register(command_review_svc.New(bootstrap.CommandReviewTimeout, nil, nil))
	t.Cleanup(func() { command_review_svc.Register(orig) })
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
	assert.Equal(t, policy.SessionPermissionModeReadOnly, got.DefaultPermissionMode)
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
