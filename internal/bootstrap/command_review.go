package bootstrap

import (
	"context"
	"time"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/ai/permission"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/repository/command_review_repo"
	"github.com/opskat/opskat/internal/service/command_review_svc"
	"github.com/opskat/opskat/internal/service/command_review_svc/builtinllm"
	"github.com/opskat/opskat/internal/service/command_review_svc/reviewerreg"
)

type extReviewerSource interface {
	command_review_svc.ReviewerSource
	State(ctx context.Context, lang string) command_review_svc.State
	Reviewer(ctx context.Context, name string) (command_review_svc.Reviewer, error)
}

type builtinReviewerSource interface {
	Info(ctx context.Context, lang string) command_review_svc.ReviewerInfo
	CheckReady(ctx context.Context) error
	Reviewer(ctx context.Context) (command_review_svc.Reviewer, error)
}

// compositeReviewerSource 组合 WASM 审核扩展注册表与内置 builtin:llm 审核器，
// 在保持单扩展老配置 100% 向后兼容的同时，让零扩展安装也可开箱即用内置 AI 审核。
type compositeReviewerSource struct {
	ext      extReviewerSource
	builtin  builtinReviewerSource
	selected func() string
}

var _ command_review_svc.ReviewerSource = (*compositeReviewerSource)(nil)

func newCompositeReviewerSource(
	ext extReviewerSource,
	builtin builtinReviewerSource,
	selected func() string,
) *compositeReviewerSource {
	return &compositeReviewerSource{
		ext:      ext,
		builtin:  builtin,
		selected: selected,
	}
}

func hasReviewerInfo(reviewers []command_review_svc.ReviewerInfo, name string) bool {
	for _, r := range reviewers {
		if r.Name == name {
			return true
		}
	}
	return false
}

func (s *compositeReviewerSource) State(ctx context.Context, lang string) command_review_svc.State {
	extState := s.ext.State(ctx, lang)
	reviewers := make([]command_review_svc.ReviewerInfo, 0, 1+len(extState.Reviewers))
	reviewers = append(reviewers, s.builtin.Info(ctx, lang))
	reviewers = append(reviewers, extState.Reviewers...)

	st := command_review_svc.State{Reviewers: reviewers}
	sel := s.selected()

	switch {
	case sel == builtinllm.Name:
		st.Selected = builtinllm.Name
		st.Active = builtinllm.Name
		if s.builtin.CheckReady(ctx) != nil {
			st.Problem = aictx.ReviewReasonNotConfigured
		}
	case sel != "" && hasReviewerInfo(extState.Reviewers, sel):
		st.Selected = extState.Selected
		st.Active = extState.Active
		st.Problem = extState.Problem
	case extState.Active != "" && len(extState.Reviewers) == 1:
		st.Active = extState.Active
		st.Problem = extState.Problem
	default:
		st.Active = builtinllm.Name
		if s.builtin.CheckReady(ctx) != nil {
			st.Problem = aictx.ReviewReasonNotConfigured
		}
	}
	return st
}

func (s *compositeReviewerSource) Current(ctx context.Context) (command_review_svc.Reviewer, error) {
	sel := s.selected()
	if sel == builtinllm.Name {
		return s.builtin.Reviewer(ctx)
	}
	extState := s.ext.State(ctx, "")
	if sel != "" && hasReviewerInfo(extState.Reviewers, sel) {
		return s.ext.Reviewer(ctx, sel)
	}
	if extState.Active != "" && len(extState.Reviewers) == 1 {
		return s.ext.Current(ctx)
	}
	return s.builtin.Reviewer(ctx)
}

func (s *compositeReviewerSource) Reviewer(ctx context.Context, name string) (command_review_svc.Reviewer, error) {
	if name == builtinllm.Name {
		return s.builtin.Reviewer(ctx)
	}
	return s.ext.Reviewer(ctx, name)
}

func selectedCommandReviewer() string {
	if cfg := GetConfig(); cfg != nil {
		return cfg.CommandReviewExtension
	}
	return ""
}

// commandReviewers 是审核服务的组合审核器来源：内置 builtin:llm 与进程的 WASM 审核器注册表并存。
var commandReviewers = newCompositeReviewerSource(
	reviewerreg.Default().Selecting(selectedCommandReviewer),
	builtinllm.NewSource(BuiltinCommandReviewerConfig, nil),
	selectedCommandReviewer,
)

// registerCommandReview 注册命令的模型审核服务，并把它作为审核端口注入权限检查。
// 桌面端和 opsctl 都经 Init 走到这里，两边用同一份设置和同一个数据库缓存。
func registerCommandReview() {
	svc := command_review_svc.New(
		CommandReviewTimeout,
		command_review_svc.NewRepoCache(command_review_repo.CommandReview()),
		commandReviewers,
	)
	command_review_svc.Register(svc)
	permission.SetReviewer(svc)
}

// CommandReviewTimeout 是每次调用审核器的超时，没设置或配置未加载时用默认值。
func CommandReviewTimeout() time.Duration {
	if cfg := GetConfig(); cfg != nil && cfg.CommandReviewTimeoutMs > 0 {
		return time.Duration(cfg.CommandReviewTimeoutMs) * time.Millisecond
	}
	return command_review_svc.DefaultTimeout
}

// DefaultAIPermissionMode 返回新建 AI 会话的默认权限模式；未加载配置或非法值回退为 read_only。
func DefaultAIPermissionMode() string {
	cfg := GetConfig()
	if cfg == nil {
		return policy.SessionPermissionModeReadOnly
	}
	return policy.NormalizeSessionPermissionMode(cfg.DefaultAIPermissionMode)
}

// BuiltinCommandReviewerConfig 返回内置 AI 命令审核器的当前配置；未加载配置时返回零值。
func BuiltinCommandReviewerConfig() builtinllm.Config {
	cfg := GetConfig()
	if cfg == nil {
		return builtinllm.Config{}
	}
	return builtinllm.Config{
		ProviderID:      cfg.CommandReviewProviderID,
		Model:           cfg.CommandReviewModel,
		ReasoningEffort: cfg.CommandReviewReasoningEffort,
	}
}

// CommandReviewState 是设置页和权限模式卡片看到的审核状态，审核器的显示名按 lang。
func CommandReviewState(ctx context.Context, lang string) command_review_svc.State {
	return commandReviewers.State(ctx, lang)
}

// CommandReviewer 返回名为 name 的审核器（选没选用都行），供设置页测试；不是现在能用的
// 审核器时返回 ErrReviewerUnavailable，配置不完整时返回 ErrNotConfigured。
func CommandReviewer(ctx context.Context, name string) (command_review_svc.Reviewer, error) {
	return commandReviewers.Reviewer(ctx, name)
}
