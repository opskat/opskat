package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/ai/permission"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	policyent "github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/asset_repo/mock_asset_repo"
	"github.com/opskat/opskat/internal/service/command_review_svc"
	"github.com/opskat/opskat/internal/service/command_review_svc/builtinllm"
)

func TestCommandReviewTimeoutDefaultsWhenUnset(t *testing.T) {
	orig := appConfig
	t.Cleanup(func() { appConfig = orig })

	appConfig = nil
	assert.Equal(t, command_review_svc.DefaultTimeout, CommandReviewTimeout())
	appConfig = &AppConfig{}
	assert.Equal(t, command_review_svc.DefaultTimeout, CommandReviewTimeout())
	appConfig = &AppConfig{CommandReviewTimeoutMs: 8000}
	assert.Equal(t, 8*time.Second, CommandReviewTimeout())
}

func TestDefaultAIPermissionModeAndBuiltinConfig(t *testing.T) {
	orig := appConfig
	t.Cleanup(func() { appConfig = orig })

	appConfig = nil
	assert.Equal(t, policyent.SessionPermissionModeReadOnly, DefaultAIPermissionMode())
	assert.Equal(t, builtinllm.Config{}, BuiltinCommandReviewerConfig())

	appConfig = &AppConfig{DefaultAIPermissionMode: "invalid"}
	assert.Equal(t, policyent.SessionPermissionModeReadOnly, DefaultAIPermissionMode())

	appConfig = &AppConfig{
		DefaultAIPermissionMode:      policyent.SessionPermissionModeAssisted,
		CommandReviewProviderID:      3,
		CommandReviewModel:           "gpt-4.1-mini",
		CommandReviewReasoningEffort: "low",
	}
	assert.Equal(t, policyent.SessionPermissionModeAssisted, DefaultAIPermissionMode())
	assert.Equal(t, builtinllm.Config{
		ProviderID:      3,
		Model:           "gpt-4.1-mini",
		ReasoningEffort: "low",
	}, BuiltinCommandReviewerConfig())
}

type fakeReviewer struct {
	name string
}

func (f fakeReviewer) Identity() command_review_svc.Identity {
	return command_review_svc.Identity{Name: f.name}
}
func (f fakeReviewer) Questions() []command_review_svc.Question { return nil }
func (f fakeReviewer) MaxCommandLen() int                       { return 1000 }
func (f fakeReviewer) Review(context.Context, string, string, string) (command_review_svc.Answer, error) {
	return command_review_svc.Answer{Outcome: command_review_svc.AnswerPass}, nil
}

type stubExtSource struct {
	state      command_review_svc.State
	currentRev command_review_svc.Reviewer
	currentErr error
	byName     map[string]command_review_svc.Reviewer
	byNameErr  map[string]error

	currentCalls  int
	reviewerCalls []string
}

func (s *stubExtSource) State(context.Context, string) command_review_svc.State {
	return s.state
}

func (s *stubExtSource) Current(context.Context) (command_review_svc.Reviewer, error) {
	s.currentCalls++
	return s.currentRev, s.currentErr
}

func (s *stubExtSource) Reviewer(_ context.Context, name string) (command_review_svc.Reviewer, error) {
	s.reviewerCalls = append(s.reviewerCalls, name)
	if err, ok := s.byNameErr[name]; ok {
		return nil, err
	}
	if rev, ok := s.byName[name]; ok {
		return rev, nil
	}
	return nil, command_review_svc.ErrReviewerUnavailable
}

type stubBuiltinSource struct {
	readyErr      error
	rev           command_review_svc.Reviewer
	reviewerCalls int
}

func (s *stubBuiltinSource) Info(_ context.Context, lang string) command_review_svc.ReviewerInfo {
	name := "Built-in AI Reviewer"
	if lang == "zh-CN" {
		name = "内置 AI 审核器"
	}
	return command_review_svc.ReviewerInfo{
		Name:        builtinllm.Name,
		DisplayName: name,
		Version:     builtinllm.Version,
		Usable:      true,
		Signed:      true,
	}
}

func (s *stubBuiltinSource) CheckReady(context.Context) error {
	return s.readyErr
}

func (s *stubBuiltinSource) Reviewer(context.Context) (command_review_svc.Reviewer, error) {
	s.reviewerCalls++
	if s.readyErr != nil {
		return nil, s.readyErr
	}
	return s.rev, nil
}

func TestCompositeReviewerSource_SelectionRules(t *testing.T) {
	ctx := context.Background()

	t.Run("规则 1：显式选中 builtin:llm 时无论是否安装扩展都走内置审核器", func(t *testing.T) {
		ext := &stubExtSource{
			state: command_review_svc.State{
				Reviewers: []command_review_svc.ReviewerInfo{{Name: "ext-a", Usable: true}},
				Active:    "ext-a",
			},
			currentRev: fakeReviewer{name: "ext-a"},
		}
		builtin := &stubBuiltinSource{rev: fakeReviewer{name: builtinllm.Name}}
		src := newCompositeReviewerSource(ext, builtin, func() string { return builtinllm.Name })

		st := src.State(ctx, "zh-CN")
		require.Len(t, st.Reviewers, 2)
		assert.Equal(t, builtinllm.Name, st.Reviewers[0].Name)
		assert.Equal(t, "ext-a", st.Reviewers[1].Name)
		assert.Equal(t, builtinllm.Name, st.Selected)
		assert.Equal(t, builtinllm.Name, st.Active)
		assert.Empty(t, st.Problem)

		rev, err := src.Current(ctx)
		require.NoError(t, err)
		assert.Equal(t, builtinllm.Name, rev.Identity().Name)
		assert.Equal(t, 1, builtin.reviewerCalls)
		assert.Equal(t, 0, ext.currentCalls)

		// 内置审核器未配置好时报告 not_configured，Current 返回 ErrNotConfigured
		builtin.readyErr = command_review_svc.ErrNotConfigured
		st = src.State(ctx, "en")
		assert.Equal(t, builtinllm.Name, st.Selected)
		assert.Equal(t, builtinllm.Name, st.Active)
		assert.Equal(t, aictx.ReviewReasonNotConfigured, st.Problem)

		_, err = src.Current(ctx)
		assert.ErrorIs(t, err, command_review_svc.ErrNotConfigured)
	})

	t.Run("规则 2：显式选中已安装扩展时沿用扩展状态并调用 ext.Reviewer", func(t *testing.T) {
		ext := &stubExtSource{
			state: command_review_svc.State{
				Reviewers: []command_review_svc.ReviewerInfo{
					{Name: "ext-a", Usable: true},
					{Name: "ext-b", Usable: true},
				},
				Selected: "ext-b",
				Active:   "ext-b",
				Problem:  aictx.ReviewReasonNotConfigured,
			},
			byName: map[string]command_review_svc.Reviewer{
				"ext-b": fakeReviewer{name: "ext-b"},
			},
		}
		builtin := &stubBuiltinSource{rev: fakeReviewer{name: builtinllm.Name}}
		src := newCompositeReviewerSource(ext, builtin, func() string { return "ext-b" })

		st := src.State(ctx, "en")
		require.Len(t, st.Reviewers, 3)
		assert.Equal(t, builtinllm.Name, st.Reviewers[0].Name)
		assert.Equal(t, "ext-b", st.Selected)
		assert.Equal(t, "ext-b", st.Active)
		assert.Equal(t, aictx.ReviewReasonNotConfigured, st.Problem)

		rev, err := src.Current(ctx)
		require.NoError(t, err)
		assert.Equal(t, "ext-b", rev.Identity().Name)
		assert.Equal(t, []string{"ext-b"}, ext.reviewerCalls)
		assert.Equal(t, 0, builtin.reviewerCalls)
	})

	t.Run("规则 3：未指定或选中已卸载扩展且恰好有 1 个可用扩展时保持向后兼容", func(t *testing.T) {
		for _, sel := range []string{"", "deleted-ext"} {
			ext := &stubExtSource{
				state: command_review_svc.State{
					Reviewers: []command_review_svc.ReviewerInfo{{Name: "ext-only", Usable: true}},
					Active:    "ext-only",
				},
				currentRev: fakeReviewer{name: "ext-only"},
			}
			builtin := &stubBuiltinSource{rev: fakeReviewer{name: builtinllm.Name}}
			src := newCompositeReviewerSource(ext, builtin, func() string { return sel })

			st := src.State(ctx, "en")
			assert.Empty(t, st.Selected)
			assert.Equal(t, "ext-only", st.Active)
			assert.Empty(t, st.Problem)

			rev, err := src.Current(ctx)
			require.NoError(t, err)
			assert.Equal(t, "ext-only", rev.Identity().Name)
			assert.Equal(t, 1, ext.currentCalls)
			assert.Equal(t, 0, builtin.reviewerCalls)
		}
	})

	t.Run("规则 4：无扩展、多扩展未选或唯一扩展不可用时自动启用 builtin:llm", func(t *testing.T) {
		cases := []struct {
			name     string
			extState command_review_svc.State
			sel      string
		}{
			{
				name:     "无任何扩展",
				extState: command_review_svc.State{Problem: aictx.ReviewReasonNoReviewer},
			},
			{
				name: "多个扩展且未选择",
				extState: command_review_svc.State{
					Reviewers: []command_review_svc.ReviewerInfo{
						{Name: "ext-a", Usable: true},
						{Name: "ext-b", Usable: true},
					},
					Problem: aictx.ReviewReasonNoReviewer,
				},
			},
			{
				name: "单个扩展但不可用（Active 为空）",
				extState: command_review_svc.State{
					Reviewers: []command_review_svc.ReviewerInfo{{Name: "ext-broken", Usable: false}},
					Problem:   aictx.ReviewReasonReviewerUnavailable,
				},
			},
			{
				name:     "选中了已卸载扩展且无其他扩展",
				extState: command_review_svc.State{Problem: aictx.ReviewReasonNoReviewer},
				sel:      "removed-ext",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				ext := &stubExtSource{state: tc.extState}
				builtin := &stubBuiltinSource{rev: fakeReviewer{name: builtinllm.Name}}
				src := newCompositeReviewerSource(ext, builtin, func() string { return tc.sel })

				st := src.State(ctx, "en")
				assert.Empty(t, st.Selected)
				assert.Equal(t, builtinllm.Name, st.Active)
				assert.Empty(t, st.Problem)

				rev, err := src.Current(ctx)
				require.NoError(t, err)
				assert.Equal(t, builtinllm.Name, rev.Identity().Name)

				// 若内置审核器未配置好则上报 not_configured
				builtin.readyErr = command_review_svc.ErrNotConfigured
				st = src.State(ctx, "en")
				assert.Equal(t, builtinllm.Name, st.Active)
				assert.Equal(t, aictx.ReviewReasonNotConfigured, st.Problem)
			})
		}
	})

	t.Run("Reviewer 按名称路由到 builtin:llm 或扩展来源", func(t *testing.T) {
		ext := &stubExtSource{
			byName: map[string]command_review_svc.Reviewer{"ext-a": fakeReviewer{name: "ext-a"}},
			byNameErr: map[string]error{
				"missing": errors.New("not found"),
			},
		}
		builtin := &stubBuiltinSource{rev: fakeReviewer{name: builtinllm.Name}}
		src := newCompositeReviewerSource(ext, builtin, func() string { return "" })

		rev, err := src.Reviewer(ctx, builtinllm.Name)
		require.NoError(t, err)
		assert.Equal(t, builtinllm.Name, rev.Identity().Name)

		rev, err = src.Reviewer(ctx, "ext-a")
		require.NoError(t, err)
		assert.Equal(t, "ext-a", rev.Identity().Name)

		_, err = src.Reviewer(ctx, "missing")
		assert.Error(t, err)
	})
}

// 没有任何审核扩展且未配置 AI Provider 时：内置 builtin:llm 自动启用并按"未配置" fail-closed。
// 辅助审批照常问人，Autopilot 拒绝，默认模式与以前一样，绝不因审核器未就绪而放行。
func TestNoReviewerFailsClosedPerPermissionMode(t *testing.T) {
	origService, origConfig := command_review_svc.Default(), appConfig
	t.Cleanup(func() {
		command_review_svc.Register(origService)
		permission.SetReviewer(nil)
		appConfig = origConfig
	})
	appConfig = &AppConfig{CommandReviewExtension: "jev-command-review"} // 选了，但它不是候选
	registerCommandReview()

	ctrl := gomock.NewController(t)
	assets := mock_asset_repo.NewMockAssetRepo(ctrl)
	origAssets := asset_repo.Asset()
	asset_repo.RegisterAsset(assets)
	t.Cleanup(func() { asset_repo.RegisterAsset(origAssets) })

	providers := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
	origProviders := ai_provider_repo.AIProvider()
	ai_provider_repo.RegisterAIProvider(providers)
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(origProviders) })
	providers.EXPECT().GetActive(gomock.Any()).Return(nil, gorm.ErrRecordNotFound).AnyTimes()
	providers.EXPECT().List(gomock.Any()).Return(nil, nil).AnyTimes()

	policy, err := json.Marshal(asset_entity.CommandPolicy{AllowList: []string{"ls *"}})
	require.NoError(t, err)
	assetWithMode := func(id int64, mode string) {
		assets.EXPECT().Find(gomock.Any(), id).Return(&asset_entity.Asset{
			ID: id, Type: asset_entity.AssetTypeSSH, PermissionMode: mode, CmdPolicy: string(policy),
		}, nil).AnyTimes()
	}
	assetWithMode(1, policyent.PermissionModeDefault)
	assetWithMode(2, policyent.PermissionModeAssisted)
	assetWithMode(3, policyent.PermissionModeAutopilot)
	assetWithMode(4, "") // 没设置、也没有分组可沿用：按默认

	ctx := context.Background()
	const cmd = "systemctl restart nginx" // 规则没放行也没拒绝：原本要问人

	for _, id := range []int64{1, 4} {
		def := permission.CheckPermission(ctx, asset_entity.AssetTypeSSH, id, cmd)
		assert.Equal(t, aictx.NeedConfirm, def.Decision)
		assert.Nil(t, def.Review, "default mode is not reviewed")
	}

	assisted := permission.CheckPermission(ctx, asset_entity.AssetTypeSSH, 2, cmd)
	assert.Equal(t, aictx.NeedConfirm, assisted.Decision)
	require.NotNil(t, assisted.Review)
	assert.Equal(t, aictx.ReviewFail, assisted.Review.Outcome)
	assert.Equal(t, aictx.ReviewReasonNotConfigured, assisted.Review.Reason)
	// 权限检查经注入的审核服务审核（而不是端口没注入时的兜底失败）：失败记进了服务的状态。
	assert.Equal(t, aictx.ReviewReasonNotConfigured, command_review_svc.Default().Status().LastFailReason)

	autopilot := permission.CheckPermission(ctx, asset_entity.AssetTypeSSH, 3, cmd)
	assert.Equal(t, aictx.Deny, autopilot.Decision)
	assert.Equal(t, aictx.SourceAutopilotDeny, autopilot.DecisionSource)
	require.NotNil(t, autopilot.Review)
	assert.Equal(t, aictx.ReviewReasonNotConfigured, autopilot.Review.Reason)
}
