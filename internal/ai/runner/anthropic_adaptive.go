package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	cagoProvider "github.com/cago-frame/agents/provider"
	cagoAnthropics "github.com/cago-frame/agents/provider/anthropics"

	"github.com/opskat/opskat/internal/pkg/netproxy"
)

type anthropicThinkingEffortContextKey struct{}

func withAnthropicThinkingEffort(ctx context.Context, effort string) context.Context {
	return context.WithValue(ctx, anthropicThinkingEffortContextKey{}, effort)
}

func anthropicThinkingEffortFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	effort, _ := ctx.Value(anthropicThinkingEffortContextKey{}).(string)
	return effort
}

// legacyAnthropicBudgetPattern 匹配仅支持旧版 thinking.type="enabled" + budget_tokens
// 的已知老一代 Anthropic 模型：
//   - claude-3-7-* / claude-3.7-*
//   - claude-*-4-0* / claude-*-4.0* / claude-(sonnet|opus)-4-20250514*
//   - claude-*-4-1* / claude-*-4.1*
//   - claude-*-4-5* / claude-*-4.5*
//
// 其余新模型（Claude 4.6 / 4.7 / 5 / 自定义中转模型）一律走新版 adaptive thinking + output_config.effort。
var legacyAnthropicBudgetPattern = regexp.MustCompile(
	`(?:^|[/.])claude-(?:3[.-]7(?:$|[^0-9])|(?:[a-z0-9-]+-)?4[.-][015](?:$|[^0-9])|(?:sonnet|opus)-4-20250514(?:$|[^0-9]))`,
)

func usesLegacyAnthropicBudget(model string) bool {
	m := strings.ToLower(strings.TrimSpace(model))
	if m == "" {
		return false
	}
	return legacyAnthropicBudgetPattern.MatchString(m)
}

func legacyAnthropicBudget(effort string) int64 {
	switch effort {
	case "low":
		return 1024
	case "medium":
		return 4096
	case "high":
		return 16000
	case "xhigh":
		return 32000
	case "max":
		return 64000
	default:
		return 1024
	}
}

// anthropicAdaptiveProvider 在不侵入 cago/provider/anthropics 的前提下，通过 context
// 将思考 effort 透传给 anthropicThinkingTransport，让新模型使用 adaptive thinking +
// output_config.effort，老模型继续使用 budget_tokens。
type anthropicAdaptiveProvider struct {
	inner cagoProvider.Provider
}

func newAnthropicProvider(apiBase, apiKey string, headers map[string]string) cagoProvider.Provider {
	transport := &anthropicThinkingTransport{base: netproxy.Transport()}
	inner := cagoAnthropics.NewProvider(cagoAnthropics.Config{
		BaseURL:    apiBase,
		APIKey:     apiKey,
		Headers:    headers,
		HTTPClient: &http.Client{Transport: transport},
	})
	return &anthropicAdaptiveProvider{inner: inner}
}

func (p *anthropicAdaptiveProvider) Name() string {
	return p.inner.Name()
}

func (p *anthropicAdaptiveProvider) ChatCompletion(ctx context.Context, req *cagoProvider.CompletionRequest) (*cagoProvider.CompletionResponse, error) {
	ctx, prepared := prepareAnthropicThinking(ctx, req)
	return p.inner.ChatCompletion(ctx, prepared)
}

func (p *anthropicAdaptiveProvider) ChatStream(ctx context.Context, req *cagoProvider.CompletionRequest) (<-chan cagoProvider.StreamChunk, error) {
	ctx, prepared := prepareAnthropicThinking(ctx, req)
	return p.inner.ChatStream(ctx, prepared)
}

func prepareAnthropicThinking(ctx context.Context, req *cagoProvider.CompletionRequest) (context.Context, *cagoProvider.CompletionRequest) {
	if req == nil || req.Thinking == nil {
		return ctx, req
	}
	effort := NormalizeReasoningEffort(ProtocolAnthropic, string(req.Thinking.Effort))
	if effort == "" {
		// 显式清空 Thinking，避免 cagoAnthropics 把空/无效 Effort 当成默认 1024 budget 启用思考。
		cloned := *req
		cloned.Thinking = nil
		return ctx, &cloned
	}
	return withAnthropicThinkingEffort(ctx, effort), req
}

// anthropicThinkingTransport 拦截出站 Anthropic POST JSON 请求，根据目标模型改写思考参数。
type anthropicThinkingTransport struct {
	base http.RoundTripper
}

func (t *anthropicThinkingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	effort := anthropicThinkingEffortFromContext(req.Context())
	if effort == "" || req.Method != http.MethodPost || req.Body == nil {
		return t.base.RoundTrip(req)
	}
	ct := strings.ToLower(req.Header.Get("Content-Type"))
	if ct != "" && !strings.Contains(ct, "json") {
		return t.base.RoundTrip(req)
	}

	raw, err := io.ReadAll(req.Body)
	_ = req.Body.Close()
	if err != nil {
		return nil, err
	}

	rewritten, changed := rewriteAnthropicThinkingBody(raw, effort)
	clone := req.Clone(req.Context())
	bodyBytes := raw
	if changed {
		bodyBytes = rewritten
	}
	clone.Body = io.NopCloser(bytes.NewReader(bodyBytes))
	clone.ContentLength = int64(len(bodyBytes))
	clone.GetBody = func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(bodyBytes)), nil
	}
	return t.base.RoundTrip(clone)
}

func rewriteAnthropicThinkingBody(raw []byte, effort string) ([]byte, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var payload map[string]any
	if err := dec.Decode(&payload); err != nil || payload == nil {
		return nil, false
	}
	model, _ := payload["model"].(string)
	if strings.TrimSpace(model) == "" {
		return nil, false
	}

	if usesLegacyAnthropicBudget(model) {
		ensureLegacyAnthropicBudget(payload, effort)
	} else {
		payload["thinking"] = map[string]any{"type": "adaptive"}
		outCfg, ok := payload["output_config"].(map[string]any)
		if !ok || outCfg == nil {
			outCfg = make(map[string]any)
		}
		outCfg["effort"] = effort
		payload["output_config"] = outCfg
	}

	rewritten, err := json.Marshal(payload)
	if err != nil {
		return nil, false
	}
	return rewritten, true
}

func ensureLegacyAnthropicBudget(payload map[string]any, effort string) {
	maxTokens, _ := parseJSONInt64(payload["max_tokens"])

	if thinking, ok := payload["thinking"].(map[string]any); ok && thinking["type"] == "enabled" {
		budget, okBudget := parseJSONInt64(thinking["budget_tokens"])
		if !okBudget || budget < 1024 {
			budget = 1024
			thinking["budget_tokens"] = budget
		}
		if maxTokens <= budget {
			payload["max_tokens"] = budget + 1
		}
		return
	}

	budget := legacyAnthropicBudget(effort)
	if maxTokens > 1024 {
		if budget >= maxTokens {
			budget = maxTokens - 1
		}
	} else {
		budget = 1024
		payload["max_tokens"] = int64(2048)
	}
	payload["thinking"] = map[string]any{
		"type":          "enabled",
		"budget_tokens": budget,
	}
}

func parseJSONInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case json.Number:
		i, err := n.Int64()
		if err == nil {
			return i, true
		}
		f, err := strconv.ParseFloat(n.String(), 64)
		if err == nil {
			return int64(f), true
		}
	case float64:
		return int64(n), true
	case int64:
		return n, true
	case int:
		return int64(n), true
	}
	return 0, false
}
