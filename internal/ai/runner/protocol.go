package runner

import (
	"net/http"
	"strings"

	cagoProvider "github.com/cago-frame/agents/provider"
	cagoAnthropics "github.com/cago-frame/agents/provider/anthropics"
	cagoOpenAI "github.com/cago-frame/agents/provider/openai"
	cagoOpenAIResponse "github.com/cago-frame/agents/provider/openai_response"
	"github.com/sashabaranov/go-openai"

	"github.com/opskat/opskat/internal/pkg/netproxy"
)

const (
	// ProtocolOpenAI OpenAI Chat Completions 协议（兼容 OpenAI / DeepSeek / Ollama 等）。
	ProtocolOpenAI = "openai"
	// ProtocolOpenAIResponses OpenAI Responses API 协议（/responses）。
	ProtocolOpenAIResponses = "openai_responses"
	// ProtocolAnthropic Anthropic Messages API 协议。
	ProtocolAnthropic = "anthropic"

	defaultOpenAIAPIBase    = "https://api.openai.com/v1"
	defaultAnthropicAPIBase = "https://api.anthropic.com"
)

// ProtocolDescriptor 描述单个 AI Provider 协议的元信息与构造钩子。
// 新增协议只需在此注册，不在调度点扩散 switch（OCP）。
type ProtocolDescriptor struct {
	ID                   string
	DefaultAPIBase       string
	SupportsMaxReasoning bool
	Build                func(opts ProviderOptions, headers map[string]string) (cagoProvider.Provider, error)
	FetchModels          func(apiBase, apiKey string, headers map[string]string) ([]ModelInfo, error)
}

var protocolRegistry = map[string]ProtocolDescriptor{
	ProtocolOpenAI: {
		ID:                   ProtocolOpenAI,
		DefaultAPIBase:       defaultOpenAIAPIBase,
		SupportsMaxReasoning: false,
		Build:                buildOpenAIProvider,
		FetchModels:          fetchOpenAIModels,
	},
	ProtocolOpenAIResponses: {
		ID:                   ProtocolOpenAIResponses,
		DefaultAPIBase:       defaultOpenAIAPIBase,
		SupportsMaxReasoning: false,
		Build:                buildOpenAIResponsesProvider,
		FetchModels:          fetchOpenAIModels,
	},
	ProtocolAnthropic: {
		ID:                   ProtocolAnthropic,
		DefaultAPIBase:       defaultAnthropicAPIBase,
		SupportsMaxReasoning: true,
		Build:                buildAnthropicProvider,
		FetchModels:          fetchAnthropicModels,
	},
}

// LookupProtocol 按协议标识查找描述符。空串 "" 按历史默认视为 ProtocolOpenAI。
func LookupProtocol(protocolType string) (ProtocolDescriptor, bool) {
	if protocolType == "" {
		protocolType = ProtocolOpenAI
	}
	desc, ok := protocolRegistry[protocolType]
	return desc, ok
}

// SupportedProtocol 判断协议标识是否已注册受支持。
func SupportedProtocol(protocolType string) bool {
	_, ok := LookupProtocol(protocolType)
	return ok
}

// NormalizeReasoningEffort 按协议能力规整推理强度档位：
//   - 不支持的协议返回 ""；
//   - "" / "none" / "off" 返回 ""（表示关闭）；
//   - 不支持 max 档位的协议（非 Anthropic）将 "max" 降级为 "high"；
//   - 合法档位 "low"|"medium"|"high"|"xhigh"|"max" 原样返回，未知值返回 ""。
func NormalizeReasoningEffort(protocolType, effort string) string {
	desc, ok := LookupProtocol(protocolType)
	if !ok {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "", "none", "off":
		return ""
	case "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max":
		if !desc.SupportsMaxReasoning {
			return "high"
		}
		return "max"
	default:
		return ""
	}
}

func buildOpenAIProvider(opts ProviderOptions, headers map[string]string) (cagoProvider.Provider, error) {
	cfg := openai.DefaultConfig(opts.APIKey)
	if opts.Entity.APIBase != "" {
		cfg.BaseURL = opts.Entity.APIBase
	}
	rt := netproxy.Transport()
	if len(headers) > 0 {
		rt = &headerInjectingTransport{base: rt, headers: headers}
	}
	cfg.HTTPClient = &http.Client{Transport: rt}
	return cagoOpenAI.NewProvider(cfg), nil
}

func buildOpenAIResponsesProvider(opts ProviderOptions, headers map[string]string) (cagoProvider.Provider, error) {
	return cagoOpenAIResponse.NewProvider(cagoOpenAIResponse.Config{
		BaseURL:    opts.Entity.APIBase,
		APIKey:     opts.APIKey,
		Headers:    headers,
		HTTPClient: &http.Client{Transport: netproxy.Transport()},
	}), nil
}

func buildAnthropicProvider(opts ProviderOptions, headers map[string]string) (cagoProvider.Provider, error) {
	return cagoAnthropics.NewProvider(cagoAnthropics.Config{
		BaseURL:    opts.Entity.APIBase,
		APIKey:     opts.APIKey,
		Headers:    headers,
		HTTPClient: &http.Client{Transport: netproxy.Transport()},
	}), nil
}
