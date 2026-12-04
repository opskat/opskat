package system

import (
	"fmt"
	"strings"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/service/ai_provider_svc"
	"github.com/opskat/opskat/internal/service/command_review_svc"
	"github.com/opskat/opskat/pkg/extwire"
)

// commandReviewConfigErrorEvent 在审核遇到设置问题（没有审核扩展、扩展没配置好等）时发给前端，
// 同一种问题只发一次，前端据此提醒用户去设置页检查。
const commandReviewConfigErrorEvent = "command-review:config-error"

// commandReviewStatusEvent 在审核状态变化（出现失败或失败已恢复）时发给前端，载荷是 CommandReviewStatus，
// 设置页打开着时据此实时更新「最近一次未恢复的失败」。
const commandReviewStatusEvent = "command-review:status"

// 超时的取值范围，与设置页的校验一致（frontend/src/components/settings/CommandReviewSection.tsx）。
// 上限就是审核器工具声明的时限（extwire.MaxReviewTimeout）：再长的设置会被工具时限截断。
const (
	commandReviewTimeoutMin = 1000
	commandReviewTimeoutMax = int(extwire.MaxReviewTimeout / time.Millisecond)
)

// CommandReviewStatus 是本次启动以来最近一次还没恢复的审核失败。
type CommandReviewStatus struct {
	LastFailReason string `json:"lastFailReason"`
	LastFailAt     int64  `json:"lastFailAt"` // Unix 毫秒，没有失败时为 0
}

func newCommandReviewStatus(st command_review_svc.Status) CommandReviewStatus {
	if st.LastFailReason == "" {
		return CommandReviewStatus{}
	}
	return CommandReviewStatus{LastFailReason: st.LastFailReason, LastFailAt: st.LastFailAt.UnixMilli()}
}

// CommandReviewSettings 是设置页读到的、宿主侧的审核设置（含内置 AI 审核器配置与默认 AI 权限模式）。
// 具体扩展审核服务的设置属于审核扩展，在扩展设置里。
// LastFailReason / LastFailAt 是本次启动以来最近一次还没恢复的审核失败。
type CommandReviewSettings struct {
	TimeoutMs             int    `json:"timeoutMs"`
	LastFailReason        string `json:"lastFailReason"`
	LastFailAt            int64  `json:"lastFailAt"` // Unix 毫秒，没有失败时为 0
	ProviderID            int64  `json:"providerId"`
	Model                 string `json:"model"`
	ReasoningEffort       string `json:"reasoningEffort"`
	DefaultPermissionMode string `json:"defaultPermissionMode"`
}

// GetCommandReviewSettings 读取宿主侧的审核设置。
func (s *System) GetCommandReviewSettings() (*CommandReviewSettings, error) {
	var st CommandReviewStatus
	if svc := command_review_svc.Default(); svc != nil {
		st = newCommandReviewStatus(svc.Status())
	}
	builtinCfg := bootstrap.BuiltinCommandReviewerConfig()
	effort := builtinCfg.ReasoningEffort
	if effort == "" {
		effort = "none"
	}
	return &CommandReviewSettings{
		TimeoutMs:             int(bootstrap.CommandReviewTimeout().Milliseconds()),
		LastFailReason:        st.LastFailReason,
		LastFailAt:            st.LastFailAt,
		ProviderID:            builtinCfg.ProviderID,
		Model:                 builtinCfg.Model,
		ReasoningEffort:       effort,
		DefaultPermissionMode: bootstrap.DefaultAIPermissionMode(),
	}, nil
}

// validateCommandReviewTimeout 检查超时设置，单位毫秒。
func validateCommandReviewTimeout(ms int) error {
	if ms < commandReviewTimeoutMin || ms > commandReviewTimeoutMax {
		return fmt.Errorf("超时需在 %d~%d 毫秒之间", commandReviewTimeoutMin, commandReviewTimeoutMax)
	}
	return nil
}

// SaveCommandReviewTimeout 保存每次调用审核扩展的超时。
func (s *System) SaveCommandReviewTimeout(timeoutMs int) error {
	ctx := s.desktopCtx()
	if err := validateCommandReviewTimeout(timeoutMs); err != nil {
		return err
	}
	cfg := bootstrap.GetConfig()
	cfg.CommandReviewTimeoutMs = timeoutMs
	if err := bootstrap.SaveConfig(cfg); err != nil {
		logger.Ctx(ctx).Error("save command review timeout failed", zap.Error(err))
		return err
	}
	logger.Ctx(ctx).Info("command review timeout saved", zap.Int("timeoutMs", timeoutMs))
	return nil
}

// SaveBuiltinCommandReviewerConfig 保存内置 AI 命令审核器的 Provider、模型与思考强度配置。
// providerID == 0 表示自动跟随当前激活或首个已配置 AI Provider，同时清空显式模型名。
func (s *System) SaveBuiltinCommandReviewerConfig(providerID int64, model, reasoningEffort string) error {
	ctx := s.desktopCtx()
	logger.Ctx(ctx).Info("save builtin command reviewer config start",
		zap.Int64("providerID", providerID),
		zap.String("model", model),
		zap.String("reasoningEffort", reasoningEffort),
	)
	if providerID < 0 {
		err := fmt.Errorf("无效的 Provider ID: %d", providerID)
		logger.Ctx(ctx).Error("save builtin command reviewer config failed",
			zap.Int64("providerID", providerID),
			zap.Error(err),
		)
		return err
	}

	var normalizedModel string
	var normalizedEffort string
	if providerID > 0 {
		p, err := ai_provider_svc.AIProvider().Get(ctx, providerID)
		if err != nil || p == nil {
			if err == nil {
				err = fmt.Errorf("AI Provider 不存在: %d", providerID)
			} else {
				err = fmt.Errorf("AI Provider 不存在: %w", err)
			}
			logger.Ctx(ctx).Error("save builtin command reviewer config failed",
				zap.Int64("providerID", providerID),
				zap.Error(err),
			)
			return err
		}
		normalizedModel = strings.TrimSpace(model)
		normalizedEffort = runner.NormalizeReasoningEffort(p.Type, reasoningEffort)
	} else {
		// 自动 Provider 时清空显式模型，并允许保存全协议并集档位（low/medium/high/xhigh/max），
		// 运行时再按实际解析到的 Provider 协议规整。
		normalizedModel = ""
		normalizedEffort = runner.NormalizeReasoningEffort(runner.ProtocolAnthropic, reasoningEffort)
	}
	if normalizedEffort == "" {
		normalizedEffort = "none"
	}

	if err := bootstrap.UpdateConfig(func(cfg *bootstrap.AppConfig) {
		cfg.CommandReviewProviderID = providerID
		cfg.CommandReviewModel = normalizedModel
		cfg.CommandReviewReasoningEffort = normalizedEffort
	}); err != nil {
		logger.Ctx(ctx).Error("save builtin command reviewer config failed",
			zap.Int64("providerID", providerID),
			zap.String("model", normalizedModel),
			zap.String("reasoningEffort", normalizedEffort),
			zap.Error(err),
		)
		return err
	}
	logger.Ctx(ctx).Info("save builtin command reviewer config end",
		zap.Int64("providerID", providerID),
		zap.String("model", normalizedModel),
		zap.String("reasoningEffort", normalizedEffort),
	)
	return nil
}

// SaveDefaultAIPermissionMode 保存新建 AI 会话的默认权限模式（ask / read_only / assisted / auto）。
func (s *System) SaveDefaultAIPermissionMode(mode string) error {
	ctx := s.desktopCtx()
	logger.Ctx(ctx).Info("save default AI permission mode start", zap.String("mode", mode))
	if err := policy.ValidateSessionPermissionMode(mode); err != nil {
		logger.Ctx(ctx).Error("save default AI permission mode failed",
			zap.String("mode", mode),
			zap.Error(err),
		)
		return err
	}
	if err := bootstrap.UpdateConfig(func(cfg *bootstrap.AppConfig) {
		cfg.DefaultAIPermissionMode = mode
	}); err != nil {
		logger.Ctx(ctx).Error("save default AI permission mode failed",
			zap.String("mode", mode),
			zap.Error(err),
		)
		return err
	}
	logger.Ctx(ctx).Info("save default AI permission mode end", zap.String("mode", mode))
	return nil
}

// watchCommandReviewConfigErrors 把审核的设置问题和状态变化转成前端事件。
func (s *System) watchCommandReviewConfigErrors() {
	command_review_svc.Default().SetStatusListener(func(st command_review_svc.Status) {
		wailsRuntime.EventsEmit(s.ctx, commandReviewStatusEvent, newCommandReviewStatus(st))
	})
	command_review_svc.Default().SetConfigErrorListener(func(reason string) {
		logger.Ctx(s.ctx).Warn("command review config error", zap.String("reason", reason))
		wailsRuntime.EventsEmit(s.ctx, commandReviewConfigErrorEvent, reason)
	})
}
