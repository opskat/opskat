package ai

import (
	"crypto/rand"
	"fmt"
	"strings"
	"time"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/app/i18n"
	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/service/ai_provider_svc"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"
	"golang.org/x/net/http/httpguts"
)

// ExtraHeaderInput 前端提交的一条自定义请求头。
type ExtraHeaderInput struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ProviderModelInput 前端提交/展示的单个模型配置（ID 为请求名称，DisplayName 为显示名称）。
type ProviderModelInput struct {
	ID              string `json:"id"`
	DisplayName     string `json:"displayName"`
	MaxOutputTokens int    `json:"maxOutputTokens"`
	ContextWindow   int    `json:"contextWindow"`
}

// AIProviderInput 创建/更新 Provider 的入参。收成一个结构而不是继续排位置参数：
// 这个列表已经到 10 个，再加就没人能记住第 7 个 bool 是什么。
type AIProviderInput struct {
	Name             string               `json:"name"`
	Type             string               `json:"type"`
	APIBase          string               `json:"apiBase"`
	APIKey           string               `json:"apiKey"`
	Model            string               `json:"model"`
	Models           []ProviderModelInput `json:"models"`
	MaxOutputTokens  int                  `json:"maxOutputTokens"`
	ContextWindow    int                  `json:"contextWindow"`
	ReasoningEnabled bool                 `json:"reasoningEnabled"`
	ReasoningEffort  string               `json:"reasoningEffort"`
	ExtraHeaders     []ExtraHeaderInput   `json:"extraHeaders"`
}

// reservedHeaderNames 由 OpsKat 自己写在请求上的头。用户配了同名的只会被静默丢弃，
// 与其让他以为生效，不如在保存时就拒掉。
var reservedHeaderNames = map[string]bool{
	"authorization":     true,
	"x-api-key":         true,
	"anthropic-version": true,
	"content-type":      true,
}

// normalizeExtraHeaders 校验并规整前端提交的自定义请求头。
// 名称为空视为用户点了"添加"又改主意，直接丢弃；值不做裁剪，有网关要求带空格的字面量。
// 名称/值的合法性在这里判：net/http 要到发请求时才拒，那时用户早就把表单关了，
// 只会看到一条"获取模型列表失败: net/http: invalid header field name"。
func normalizeExtraHeaders(input []ExtraHeaderInput) ([]ai_provider_entity.ExtraHeader, error) {
	var out []ai_provider_entity.ExtraHeader
	seen := make(map[string]bool, len(input))
	for _, h := range input {
		name := strings.TrimSpace(h.Name)
		if name == "" {
			continue
		}
		if !httpguts.ValidHeaderFieldName(name) {
			return nil, fmt.Errorf("请求头名称 %s 不合法", name)
		}
		if !httpguts.ValidHeaderFieldValue(h.Value) {
			return nil, fmt.Errorf("请求头 %s 的值不合法", name)
		}
		key := strings.ToLower(name)
		if reservedHeaderNames[key] {
			return nil, fmt.Errorf("请求头 %s 由 OpsKat 设置，不能覆盖", name)
		}
		if seen[key] {
			return nil, fmt.Errorf("请求头 %s 重复", name)
		}
		seen[key] = true
		out = append(out, ai_provider_entity.ExtraHeader{Name: name, Value: h.Value})
	}
	return out, nil
}

// normalizeProtocolType 校验并规整 API 协议类型；空串兼容回退为 openai。
func normalizeProtocolType(protocolType string) (string, error) {
	t := strings.TrimSpace(protocolType)
	if t == "" {
		t = runner.ProtocolOpenAI
	}
	if !runner.SupportedProtocol(t) {
		return "", fmt.Errorf("不支持的 API 协议类型: %s", protocolType)
	}
	return t, nil
}

// normalizeProviderModels 规整 Provider 的默认模型与模型列表，保持 Model 与 Models 单一真相：
//   - 对 ID 做 TrimSpace，丢弃空项并按顺序去重；
//   - 若 defaultModel 非空且不在列表中，插入首位（附带 defaultMaxOut / defaultCtx）；
//   - 若 defaultModel 为空且列表非空，以首项 ID 回填为 defaultModel。
func normalizeProviderModels(defaultModel string, defaultMaxOut, defaultCtx int, input []ProviderModelInput) (string, []ai_provider_entity.ProviderModel) {
	defaultModel = strings.TrimSpace(defaultModel)
	out := make([]ai_provider_entity.ProviderModel, 0, len(input)+1)
	seen := make(map[string]bool, len(input))
	for _, m := range input {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		displayName := strings.TrimSpace(m.DisplayName)
		if displayName == id {
			displayName = ""
		}
		out = append(out, ai_provider_entity.ProviderModel{
			ID:              id,
			DisplayName:     displayName,
			MaxOutputTokens: m.MaxOutputTokens,
			ContextWindow:   m.ContextWindow,
		})
	}
	if defaultModel != "" && !seen[defaultModel] {
		out = append([]ai_provider_entity.ProviderModel{{
			ID:              defaultModel,
			MaxOutputTokens: defaultMaxOut,
			ContextWindow:   defaultCtx,
		}}, out...)
	}
	if defaultModel == "" && len(out) > 0 {
		defaultModel = out[0].ID
	}
	return defaultModel, out
}

// AIProviderInfo 返回给前端的 Provider 信息
type AIProviderInfo struct {
	ID               int64                `json:"id"`
	Name             string               `json:"name"`
	Type             string               `json:"type"`
	APIBase          string               `json:"apiBase"`
	APIKey           string               `json:"apiKey"`
	Model            string               `json:"model"`
	Models           []ProviderModelInput `json:"models"`
	MaxOutputTokens  int                  `json:"maxOutputTokens"`
	ContextWindow    int                  `json:"contextWindow"`
	ReasoningEnabled bool                 `json:"reasoningEnabled"`
	ReasoningEffort  string               `json:"reasoningEffort"`
	IsActive         bool                 `json:"isActive"`
	ExtraHeaders     []ExtraHeaderInput   `json:"extraHeaders"`
}

// toProviderInfo 把 entity 转成前端可见的形态。自定义请求头或模型列表解析失败直接报错：
// 展示成"没配过"会诱导用户照着空表单再保存一次，把库里真实存在的配置抹掉。
func toProviderInfo(p *ai_provider_entity.AIProvider, apiKey string) (AIProviderInfo, error) {
	enabled, effort := normalizeProviderReasoningConfig(p.Type, p.ReasoningEnabled, p.ReasoningEffort)
	storedHeaders, err := p.GetExtraHeaders()
	if err != nil {
		return AIProviderInfo{}, fmt.Errorf("解析 Provider 自定义请求头失败 (id=%d): %w", p.ID, err)
	}
	headers := make([]ExtraHeaderInput, 0, len(storedHeaders))
	for _, h := range storedHeaders {
		headers = append(headers, ExtraHeaderInput{Name: h.Name, Value: h.Value})
	}
	resolvedModels, err := p.ResolvedModels()
	if err != nil {
		return AIProviderInfo{}, fmt.Errorf("解析 Provider 模型列表失败 (id=%d): %w", p.ID, err)
	}
	models := make([]ProviderModelInput, 0, len(resolvedModels))
	for _, m := range resolvedModels {
		models = append(models, ProviderModelInput{
			ID:              m.ID,
			DisplayName:     m.DisplayName,
			MaxOutputTokens: m.MaxOutputTokens,
			ContextWindow:   m.ContextWindow,
		})
	}
	return AIProviderInfo{
		ID:               p.ID,
		Name:             p.Name,
		Type:             p.Type,
		APIBase:          p.APIBase,
		APIKey:           apiKey,
		Model:            p.Model,
		Models:           models,
		MaxOutputTokens:  p.MaxOutputTokens,
		ContextWindow:    p.ContextWindow,
		ReasoningEnabled: enabled,
		ReasoningEffort:  effort,
		IsActive:         p.IsActive,
		ExtraHeaders:     headers,
	}, nil
}

func normalizeProviderReasoningConfig(providerType string, reasoningEnabled bool, reasoningEffort string) (bool, string) {
	if !runner.SupportedProtocol(providerType) {
		return false, ""
	}
	if normalized := runner.NormalizeReasoningEffort(providerType, reasoningEffort); normalized != "" {
		return true, normalized
	}
	switch strings.ToLower(strings.TrimSpace(reasoningEffort)) {
	case "none", "off":
		return false, ""
	default:
		if reasoningEnabled {
			return true, "medium"
		}
		return false, ""
	}
}

// ListAIProviders 列出所有 Provider
func (a *AI) ListAIProviders() ([]AIProviderInfo, error) {
	list, err := ai_provider_svc.AIProvider().List(i18n.Ctx(a.ctx, a.lang.Lang()))
	if err != nil {
		return nil, err
	}
	result := make([]AIProviderInfo, 0, len(list))
	for _, p := range list {
		decrypted, err := ai_provider_svc.AIProvider().DecryptAPIKey(p)
		if err != nil {
			return nil, fmt.Errorf("解密 Provider API Key 失败 (id=%d): %w", p.ID, err)
		}
		info, err := toProviderInfo(p, decrypted)
		if err != nil {
			return nil, err
		}
		result = append(result, info)
	}
	return result, nil
}

// GetActiveAIProvider 获取当前激活的 Provider
func (a *AI) GetActiveAIProvider() (*AIProviderInfo, error) {
	p, err := ai_provider_svc.AIProvider().GetActive(i18n.Ctx(a.ctx, a.lang.Lang()))
	if err != nil {
		return nil, fmt.Errorf("获取激活 Provider 失败: %w", err)
	}
	if p == nil {
		return nil, nil
	}
	decrypted, err := ai_provider_svc.AIProvider().DecryptAPIKey(p)
	if err != nil {
		return nil, fmt.Errorf("解密 Provider API Key 失败 (id=%d): %w", p.ID, err)
	}
	info, err := toProviderInfo(p, decrypted)
	if err != nil {
		return nil, err
	}
	return &info, nil
}

// CreateAIProvider 创建新 Provider
func (a *AI) CreateAIProvider(in AIProviderInput) (*AIProviderInfo, error) {
	protocolType, err := normalizeProtocolType(in.Type)
	if err != nil {
		return nil, err
	}
	reasoningEnabled, reasoningEffort := normalizeProviderReasoningConfig(protocolType, in.ReasoningEnabled, in.ReasoningEffort)
	headers, err := normalizeExtraHeaders(in.ExtraHeaders)
	if err != nil {
		return nil, err
	}
	model, models := normalizeProviderModels(in.Model, in.MaxOutputTokens, in.ContextWindow, in.Models)
	p := &ai_provider_entity.AIProvider{
		Name:             in.Name,
		Type:             protocolType,
		APIBase:          in.APIBase,
		Model:            model,
		MaxOutputTokens:  in.MaxOutputTokens,
		ContextWindow:    in.ContextWindow,
		ReasoningEnabled: reasoningEnabled,
		ReasoningEffort:  reasoningEffort,
	}
	if err := p.SetModels(models); err != nil {
		return nil, err
	}
	if err := p.SetExtraHeaders(headers); err != nil {
		return nil, err
	}
	if err := ai_provider_svc.AIProvider().Create(i18n.Ctx(a.ctx, a.lang.Lang()), p, in.APIKey); err != nil {
		return nil, fmt.Errorf("创建 Provider 失败: %w", err)
	}
	info, err := toProviderInfo(p, in.APIKey)
	if err != nil {
		return nil, err
	}
	return &info, nil
}

// UpdateAIProvider 更新 Provider
func (a *AI) UpdateAIProvider(id int64, in AIProviderInput) error {
	p, err := ai_provider_svc.AIProvider().Get(i18n.Ctx(a.ctx, a.lang.Lang()), id)
	if err != nil {
		return fmt.Errorf("provider 不存在: %w", err)
	}
	protocolType, err := normalizeProtocolType(in.Type)
	if err != nil {
		return err
	}
	reasoningEnabled, reasoningEffort := normalizeProviderReasoningConfig(protocolType, in.ReasoningEnabled, in.ReasoningEffort)
	headers, err := normalizeExtraHeaders(in.ExtraHeaders)
	if err != nil {
		return err
	}
	model, models := normalizeProviderModels(in.Model, in.MaxOutputTokens, in.ContextWindow, in.Models)
	p.Name = in.Name
	p.Type = protocolType
	p.APIBase = in.APIBase
	p.Model = model
	p.MaxOutputTokens = in.MaxOutputTokens
	p.ContextWindow = in.ContextWindow
	p.ReasoningEnabled = reasoningEnabled
	p.ReasoningEffort = reasoningEffort
	if err := p.SetModels(models); err != nil {
		return err
	}
	if err := p.SetExtraHeaders(headers); err != nil {
		return err
	}
	if err := ai_provider_svc.AIProvider().Update(i18n.Ctx(a.ctx, a.lang.Lang()), p, in.APIKey); err != nil {
		return fmt.Errorf("更新 Provider 失败: %w", err)
	}

	if p.IsActive {
		return a.activateProvider(p)
	}
	return nil
}

// TestAIProviderConnection 实测当前表单配置（无需先保存）是否能与目标协议端点连通。
func (a *AI) TestAIProviderConnection(in AIProviderInput) error {
	ctx := i18n.Ctx(a.ctx, a.lang.Lang())
	start := time.Now()
	model, models := normalizeProviderModels(in.Model, in.MaxOutputTokens, in.ContextWindow, in.Models)

	logger.Ctx(ctx).Info("test AI provider connection start",
		zap.String("provider_name", in.Name),
		zap.String("protocol", in.Type),
		zap.String("api_base", in.APIBase),
		zap.String("model", model),
	)

	fail := func(protocol string, err error) error {
		logger.Ctx(ctx).Error("test AI provider connection failed",
			zap.String("provider_name", in.Name),
			zap.String("protocol", protocol),
			zap.String("api_base", in.APIBase),
			zap.String("model", model),
			zap.Duration("duration", time.Since(start)),
			zap.Error(err),
		)
		return err
	}

	protocolType, err := normalizeProtocolType(in.Type)
	if err != nil {
		return fail(in.Type, err)
	}
	if strings.TrimSpace(in.APIKey) == "" {
		return fail(protocolType, fmt.Errorf("API Key 不能为空"))
	}
	if model == "" {
		return fail(protocolType, fmt.Errorf("请先填写或选择一个模型"))
	}
	headers, err := normalizeExtraHeaders(in.ExtraHeaders)
	if err != nil {
		return fail(protocolType, err)
	}
	reasoningEnabled, reasoningEffort := normalizeProviderReasoningConfig(protocolType, in.ReasoningEnabled, in.ReasoningEffort)

	p := &ai_provider_entity.AIProvider{
		Name:             in.Name,
		Type:             protocolType,
		APIBase:          strings.TrimSpace(in.APIBase),
		Model:            model,
		MaxOutputTokens:  in.MaxOutputTokens,
		ContextWindow:    in.ContextWindow,
		ReasoningEnabled: reasoningEnabled,
		ReasoningEffort:  reasoningEffort,
	}
	if err := p.SetModels(models); err != nil {
		return fail(protocolType, err)
	}
	if err := p.SetExtraHeaders(headers); err != nil {
		return fail(protocolType, err)
	}

	if err := runner.TestConnection(ctx, runner.ProviderOptions{
		Entity:    p,
		APIKey:    in.APIKey,
		SessionID: rand.Text(),
	}, model, reasoningEffort); err != nil {
		return fail(protocolType, fmt.Errorf("测试连接失败: %w", err))
	}

	logger.Ctx(ctx).Info("test AI provider connection end",
		zap.String("provider_name", in.Name),
		zap.String("protocol", protocolType),
		zap.String("api_base", p.APIBase),
		zap.String("model", model),
		zap.Duration("duration", time.Since(start)),
	)
	return nil
}

// DeleteAIProvider 删除 Provider；若删除的是当前激活项且仍有其余供应商，自动回退激活首个可用供应商。
func (a *AI) DeleteAIProvider(id int64) error {
	ctx := i18n.Ctx(a.ctx, a.lang.Lang())
	p, err := ai_provider_svc.AIProvider().Get(ctx, id)
	if err != nil {
		return fmt.Errorf("provider 不存在: %w", err)
	}
	wasActive := p.IsActive
	if wasActive {
		a.systemCfg = nil
		a.resetRunners()
	}
	if err := ai_provider_svc.AIProvider().Delete(ctx, id); err != nil {
		return err
	}
	if wasActive {
		remaining, listErr := ai_provider_svc.AIProvider().List(ctx)
		if listErr == nil && len(remaining) > 0 {
			if setErr := ai_provider_svc.AIProvider().SetActive(ctx, remaining[0].ID); setErr == nil {
				if refreshed, getErr := ai_provider_svc.AIProvider().Get(ctx, remaining[0].ID); getErr == nil {
					_ = a.activateProvider(refreshed)
				}
			}
		}
	}
	return nil
}

// SetActiveAIProvider 切换激活 Provider 并创建 Agent
func (a *AI) SetActiveAIProvider(id int64) error {
	if err := ai_provider_svc.AIProvider().SetActive(i18n.Ctx(a.ctx, a.lang.Lang()), id); err != nil {
		return fmt.Errorf("激活 Provider 失败: %w", err)
	}
	p, err := ai_provider_svc.AIProvider().Get(i18n.Ctx(a.ctx, a.lang.Lang()), id)
	if err != nil {
		return err
	}
	return a.activateProvider(p)
}

// AIModelInfo 模型信息（ID 为请求名称，DisplayName 为可选显示名称）。
type AIModelInfo struct {
	ID              string `json:"id"`
	DisplayName     string `json:"displayName"`
	MaxOutputTokens int    `json:"maxOutputTokens"`
	ContextWindow   int    `json:"contextWindow"`
}

// FetchAIModelsInput 拉取模型列表的入参。带上自定义请求头：Provider 可能还没保存，
// 要求会话头的网关连列表都拉不到，用户就卡在"填不完表单"这一步。
type FetchAIModelsInput struct {
	Type         string             `json:"type"`
	APIBase      string             `json:"apiBase"`
	APIKey       string             `json:"apiKey"`
	ExtraHeaders []ExtraHeaderInput `json:"extraHeaders"`
}

// FetchAIModels 从 API 获取可用模型列表
func (a *AI) FetchAIModels(in FetchAIModelsInput) ([]AIModelInfo, error) {
	protocolType, err := normalizeProtocolType(in.Type)
	if err != nil {
		return nil, err
	}
	if in.APIKey == "" {
		return nil, fmt.Errorf("API Key 不能为空")
	}
	headers, err := normalizeExtraHeaders(in.ExtraHeaders)
	if err != nil {
		return nil, err
	}

	models, err := runner.FetchModels(runner.FetchModelsOptions{
		ProviderType: protocolType,
		APIBase:      in.APIBase,
		APIKey:       in.APIKey,
		ExtraHeaders: headers,
	})
	if err != nil {
		return nil, fmt.Errorf("获取模型列表失败: %w", err)
	}

	result := make([]AIModelInfo, 0, len(models))
	for _, m := range models {
		info := AIModelInfo{ID: m.ID, DisplayName: m.DisplayName}
		if d := runner.GetModelDefaults(m.ID); d != nil {
			info.MaxOutputTokens = d.MaxOutputTokens
			info.ContextWindow = d.ContextWindow
		} else {
			info.MaxOutputTokens = runner.FallbackMaxOutputTokens
			info.ContextWindow = runner.FallbackContextWindow
		}
		result = append(result, info)
	}
	return result, nil
}

// GetModelDefaults 获取模型的默认参数，未知模型返回 fallback 默认值
func (a *AI) GetModelDefaults(model string) *AIModelInfo {
	d := runner.GetModelDefaults(model)
	if d != nil {
		return &AIModelInfo{
			ID:              model,
			MaxOutputTokens: d.MaxOutputTokens,
			ContextWindow:   d.ContextWindow,
		}
	}
	return &AIModelInfo{
		ID:              model,
		MaxOutputTokens: runner.FallbackMaxOutputTokens,
		ContextWindow:   runner.FallbackContextWindow,
	}
}
