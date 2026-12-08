package runner

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/cago-frame/agents/agent"
	"github.com/cago-frame/agents/app/coding"
	cagoProvider "github.com/cago-frame/agents/provider"
	"github.com/cago-frame/agents/tool"
	"github.com/cago-frame/agents/tool/find"
	"github.com/cago-frame/agents/tool/grep"
	"github.com/cago-frame/agents/tool/ls"
	"github.com/cago-frame/agents/tool/subagent"
	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	aitool "github.com/opskat/opskat/internal/ai/tool"
	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
)

const (
	testConnectionTimeout         = 15 * time.Second
	testConnectionMaxTokens       = 16
	testConnectionThinkingMaxToks = 2048
)

// ProviderOptions 构造 cago provider 需要的传输层参数。
type ProviderOptions struct {
	Entity *ai_provider_entity.AIProvider
	APIKey string
	// SessionID 本次对话的外部会话标识，供自定义请求头里的 {{session}} 展开。
	SessionID string
}

// BuildProvider 根据 AIProvider entity + 已解密 API Key 构造 cago provider.Provider。
// 后续对话全部走 cago provider；model / max_tokens / reasoning 在 request 阶段注入，
// 这里只负责"传输层"——包括把自定义请求头挂上去。
func BuildProvider(opts ProviderOptions) (cagoProvider.Provider, error) {
	p := opts.Entity
	if p == nil {
		return nil, fmt.Errorf("provider 配置为空")
	}
	desc, ok := LookupProtocol(p.Type)
	if !ok {
		return nil, fmt.Errorf("不支持的 provider 类型: %s", p.Type)
	}
	// 自定义请求头只有 entity 一个来源，就地解析；再开一个入参等于给同一份数据留两个真相。
	configured, err := p.GetExtraHeaders()
	if err != nil {
		return nil, fmt.Errorf("解析 Provider 自定义请求头失败: %w", err)
	}
	headers := resolveExtraHeaders(configured, opts.SessionID)
	return desc.Build(opts, headers)
}

// TestConnection 发起最小对话请求验证 Provider 连通性与鉴权/思考配置是否可用。
func TestConnection(ctx context.Context, opts ProviderOptions, model, reasoningEffort string) error {
	if opts.Entity == nil {
		return fmt.Errorf("provider 配置为空")
	}
	model = strings.TrimSpace(model)
	if model == "" {
		return fmt.Errorf("模型不能为空")
	}
	if strings.TrimSpace(opts.APIKey) == "" {
		return fmt.Errorf("API Key 不能为空")
	}
	desc, ok := LookupProtocol(opts.Entity.Type)
	if !ok {
		return fmt.Errorf("不支持的 provider 类型: %s", opts.Entity.Type)
	}
	if opts.SessionID == "" {
		opts.SessionID = oneOffSessionID()
	}
	prov, err := BuildProvider(opts)
	if err != nil {
		return err
	}

	effort := NormalizeReasoningEffort(desc.ID, reasoningEffort)
	maxTokens := testConnectionMaxTokens
	var thinking *cagoProvider.ThinkingConfig
	if effort != "" {
		thinking = &cagoProvider.ThinkingConfig{Effort: cagoProvider.ThinkingEffort(effort)}
		maxTokens = testConnectionThinkingMaxToks
	}

	testCtx, cancel := context.WithTimeout(ctx, testConnectionTimeout)
	defer cancel()

	start := time.Now()
	logger.Ctx(testCtx).Info("AI provider test connection started",
		zap.String("protocol", desc.ID),
		zap.String("model", model),
		zap.String("reasoning_effort", effort),
	)

	req := &cagoProvider.CompletionRequest{
		Model: model,
		Messages: []cagoProvider.Message{
			{Role: cagoProvider.RoleUser, Content: "ping"},
		},
		MaxTokens: &maxTokens,
		Thinking:  thinking,
	}
	if _, err := prov.ChatCompletion(testCtx, req); err != nil {
		logger.Ctx(testCtx).Error("AI provider test connection failed",
			zap.String("protocol", desc.ID),
			zap.String("model", model),
			zap.String("reasoning_effort", effort),
			zap.Duration("duration", time.Since(start)),
			zap.Error(err),
		)
		return err
	}

	logger.Ctx(testCtx).Info("AI provider test connection succeeded",
		zap.String("protocol", desc.ID),
		zap.String("model", model),
		zap.String("reasoning_effort", effort),
		zap.Duration("duration", time.Since(start)),
	)
	return nil
}

// SystemConfig 组装一个 coding.System 需要的所有依赖。
// 调用方持有 *coding.System + *agent.Runner，自己处理 Send / Cancel / Steer / Close。
//
//   - Provider：可选；测试场景用 providertest.Mock 注入。非 nil 时优先使用。
//   - ProviderEntity / APIKey：生产路径——传给 BuildProvider 构造 cago provider。
//   - Cwd：coding.New 必填参数（read/write/bash 等工具的工作目录），通常为 ~/.opskat。
//   - SystemPrompt：动态系统提示词，附加到 coding 默认 system 之后。
//   - Model：覆盖 provider 默认模型。
//   - ReasoningEffort：会话级思考强度覆盖；"" 时回退读 ProviderEntity，
//     "none"/"off" 显式关闭，有效档位显式开启。
//   - Tools：额外注册到父 agent 的工具集，通常是 aitool.Tools()。
//   - aitool.LocalToolGate：可选，非 nil 时为 bash/write/edit 挂 PreToolUseHook 走用户审批。
type SystemConfig struct {
	Provider       cagoProvider.Provider
	ProviderEntity *ai_provider_entity.AIProvider
	APIKey         string
	// SessionID 本次对话的外部会话标识，供自定义请求头里的 {{session}} 展开。
	SessionID       string
	Cwd             string
	SystemPrompt    string
	Model           string
	ReasoningEffort string
	Tools           []tool.Tool
	LocalToolGate   *aitool.LocalToolGate
}

// BuildSystem 拼装 coding.System：
//   - 关掉 ~/.claude 自动加载 / skills / slash commands；
//   - 用 OpsKat 自定义 system 模板；
//   - 注册 auditMiddleware（around 模式：跑前挂 *aictx.CheckResult slot，跑后落审计）；
//   - 非空 SystemPrompt 走 coding.AppendSystem 注入；
//   - 非空 Model 走 coding.WithModel；
//   - cfg.ReasoningEffort 显式覆盖思考强度（"none"/"off" 关闭），为空时回退读 ProviderEntity，有效档位走 coding.WithThinking；
//   - 非空 Tools 走 coding.WithExtraTools；
//   - aitool.LocalToolGate 非 nil 时为 local_bash/local_write/local_edit 加审批 middleware
//     （local_read/local_grep/local_find/local_ls 只读，不审批）。注册顺序：
//     audit 在前（外层），gate 在后（内层）—— 这样 gate AbortWithDeny 后 audit
//     的 c.Next() 返回时 c.Output 已是 deny block，照样落审计。
//   - cago 的 subagent dispatch 工具不会把父 middleware 透传给 child agent。
//     Explore/Plan 工具集只读，无 local_bash/local_write/local_edit 路径；
//     GeneralPurpose 含全套 coding 工具，因此显式替换默认 GP，把 audit + aitool.LocalToolGate
//     中间件挂上。
func BuildSystem(ctx context.Context, cfg SystemConfig) (*coding.System, error) {
	prov := cfg.Provider
	if prov == nil {
		built, err := BuildProvider(ProviderOptions{
			Entity:    cfg.ProviderEntity,
			APIKey:    cfg.APIKey,
			SessionID: cfg.SessionID,
		})
		if err != nil {
			return nil, err
		}
		prov = built
	}

	opts := []coding.Option{
		coding.WithoutContextFiles(),
		coding.WithoutSkills(),
		coding.WithoutSlashCommands(),
		coding.WithSystemTemplate(opskatSystemTemplate),
		// 把本地文件/shell 7 件套（bash/write/edit/read/grep/find/ls）重命名为 local_*，
		// LLM 在工具列表里就能一眼区分本地 vs 远程。见 internal/ai/local_tool_wrap.go。
		coding.WithToolDecorator(aitool.WrapLocalTool),
		coding.WithAgentOpts(agent.Use(".*", auditMiddleware)),
		// Provider/网络瞬态错误自动重试：429/5xx/timeout/EOF 等命中 cago 默认 ShouldRetry。
		// MaxAttempts=6 = 1 次原始 + 5 次重试；指数退避序列 5s → 10s → 20s → 40s → 60s
		// (40*2=80 被 MaxDelay=60s clamp)。总等待最长 ~135s，应对共享 distributor 长时
		// 限流 / 高峰 503 持续 1-2 分钟的场景。命中 Retry-After 头时优先使用 provider 给
		// 的时间。中途断流时 cago 把已流出的 partial 文本 finalize 为 PartialErrored 并
		// 作为历史上下文续传，无须 OpsKat 介入。
		coding.WithAgentOpts(agent.Retry(agent.RetryPolicy{
			MaxAttempts:  6,
			InitialDelay: 5 * time.Second,
			MaxDelay:     60 * time.Second,
		})),
	}
	if cfg.SystemPrompt != "" {
		opts = append(opts, coding.AppendSystem(cfg.SystemPrompt))
	}
	if cfg.Model != "" {
		opts = append(opts, coding.WithModel(cfg.Model))
	}
	if effort := resolveSystemThinkingEffort(cfg, prov); effort != "" {
		opts = append(opts, coding.WithThinking(&cagoProvider.ThinkingConfig{
			Effort: cagoProvider.ThinkingEffort(effort),
		}))
	}
	if len(cfg.Tools) > 0 {
		opts = append(opts, coding.WithExtraTools(cfg.Tools...))
	}
	if cfg.LocalToolGate != nil {
		opts = append(opts, coding.WithAgentOpts(
			agent.Use(`^local_(bash|write|edit)$`, cfg.LocalToolGate.Middleware()),
		))
	}
	opts = append(opts, coding.WithExtraSubagents(
		buildGeneralPurposeEntry(prov, cfg.Cwd, cfg.LocalToolGate),
	))
	return coding.New(ctx, prov, cfg.Cwd, opts...)
}

// resolveSystemThinkingEffort 解析本次 BuildSystem 生效的思考档位：
//   - cfg.ReasoningEffort 非空时优先走显式覆盖（"none"/"off" 归为 ""，显式关闭）；
//   - cfg.ReasoningEffort 为空时兼容回退读 cfg.ProviderEntity.ReasoningEnabled + ReasoningEffort。
func resolveSystemThinkingEffort(cfg SystemConfig, prov cagoProvider.Provider) string {
	providerType := ProtocolOpenAI
	if cfg.ProviderEntity != nil {
		providerType = cfg.ProviderEntity.Type
	} else if prov != nil && SupportedProtocol(prov.Name()) {
		providerType = prov.Name()
	}

	if strings.TrimSpace(cfg.ReasoningEffort) != "" {
		return NormalizeReasoningEffort(providerType, cfg.ReasoningEffort)
	}
	if cfg.ProviderEntity != nil && cfg.ProviderEntity.ReasoningEnabled && cfg.ProviderEntity.ReasoningEffort != "" {
		return NormalizeReasoningEffort(providerType, cfg.ProviderEntity.ReasoningEffort)
	}
	return ""
}

// buildGeneralPurposeEntry 构造一个替换 coding 默认 GeneralPurpose 子 agent 的 Entry。
// 工具集 = cago GP 默认（Session.Coding 的 read/write/edit/bash 系 + grep/find/ls，经
// aitool.WrapLocalTool 把本地 7 件套改名为 local_bash/local_write/local_edit/local_read/
// local_grep/local_find/local_ls）+ opskat 全部业务工具（SSH/SQL/Redis/Mongo/K8s/
// Kafka/资产管理/审批 等，见 aitool.Tools()）。
//
// middleware 把父 agent 同款 middleware 显式注入到 child：
//   - auditMiddleware 无条件挂，保证子代理触发的所有 local_* 调用也落审计；
//   - aitool.LocalToolGate 非 nil 时挂 local_(bash|write|edit) 审批 gate（read/grep/find/ls
//     只读不需审批），与父保持同一份白名单（以 conversationID 索引）—— 用户在父
//     agent 里 allowAll 过的 pattern，子 agent 调同样命令时复用，符合直觉。
//
// 注：SubagentWithTools 是"完全替换"（cago 文档明示），所以这里要手工复刻
// generalPurposeTools 默认集（Session.Coding + grep/find/ls）再追加业务工具，
// 并且需要对所有本地 7 件套显式跑一遍 aitool.WrapLocalTool —— 父 agent 是通过
// coding.WithToolDecorator 自动套用的，subagent 走的是 SubagentWithTools 完全替换
// 路径，没有 decorator 钩子，否则子 agent 那里 LLM 看到的还是原名。
func buildGeneralPurposeEntry(prov cagoProvider.Provider, cwd string, gate *aitool.LocalToolGate) subagent.Entry {
	gpTools := buildGeneralPurposeTools(cwd)
	subOpts := []coding.SubagentOption{
		coding.SubagentWithTools(gpTools...),
		coding.SubagentWithAgentOpts(agent.Use(".*", auditMiddleware)),
	}
	if gate != nil {
		subOpts = append(subOpts, coding.SubagentWithAgentOpts(
			agent.Use(`^local_(bash|write|edit)$`, gate.Middleware()),
		))
	}
	return coding.GeneralPurpose(prov, cwd, subOpts...)
}

// buildGeneralPurposeTools 装配 GP subagent 的工具列表：
// cago Session.Coding 的 read/write/edit/bash 系 + grep/find/ls，全部经 aitool.WrapLocalTool
// 改名为 local_*；再追加 opskat 业务工具。提到包级别便于 runner_test 直接断言名字集合。
func buildGeneralPurposeTools(cwd string) []tool.Tool {
	sess := coding.NewSession(cwd)
	gpTools := append([]tool.Tool{}, sess.Coding()...)
	gpTools = append(gpTools,
		grep.New(grep.Cwd(cwd)),
		find.New(find.Cwd(cwd)),
		ls.New(ls.Cwd(cwd)),
	)
	for i, t := range gpTools {
		gpTools[i] = aitool.WrapLocalTool(t)
	}
	gpTools = append(gpTools, aitool.Tools()...)
	return gpTools
}
