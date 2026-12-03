package runner

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	cagoProvider "github.com/cago-frame/agents/provider"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
)

func TestUsesLegacyAnthropicBudget(t *testing.T) {
	legacyModels := []string{
		"claude-3-7-sonnet-20250219",
		"claude-3-7-sonnet-latest",
		"claude-3.7-sonnet",
		"claude-sonnet-4-0",
		"claude-sonnet-4-0-20250514",
		"claude-sonnet-4.0",
		"claude-sonnet-4-20250514",
		"claude-opus-4-0",
		"claude-opus-4-20250514",
		"claude-opus-4-1",
		"claude-opus-4-1-20250805",
		"claude-opus-4.1",
		"claude-sonnet-4-5",
		"claude-sonnet-4-5-20250929",
		"claude-sonnet-4.5",
		"claude-haiku-4-5-20251001",
		"claude-haiku-4.5",
		"claude-opus-4-5-20251101",
		"anthropic/claude-sonnet-4-5-20250929",
		"claude-4-5-sonnet",
	}
	for _, m := range legacyModels {
		assert.True(t, usesLegacyAnthropicBudget(m), "expected legacy budget mode for %q", m)
	}

	adaptiveModels := []string{
		"claude-sonnet-4-6",
		"claude-sonnet-4-6-20260217",
		"claude-sonnet-4.6",
		"claude-opus-4-6",
		"claude-opus-4-7",
		"claude-opus-4.7",
		"claude-opus-5",
		"claude-sonnet-5-0",
		"claude-fable-5.1",
		"claude-mythos-5-1",
		"custom-relay-claude",
		"claude-sonnet-4-50",
		"",
	}
	for _, m := range adaptiveModels {
		assert.False(t, usesLegacyAnthropicBudget(m), "expected adaptive mode for %q", m)
	}
}

func TestAnthropicAdaptive_NewModelsSendAdaptiveThinkingAndOutputConfig(t *testing.T) {
	cases := []struct {
		model  string
		effort cagoProvider.ThinkingEffort
	}{
		{"claude-sonnet-4-6", cagoProvider.ThinkingLow},
		{"claude-opus-4-6", cagoProvider.ThinkingHigh},
		{"claude-opus-4-7", cagoProvider.ThinkingXHigh},
		{"claude-opus-5", cagoProvider.ThinkingMax},
		{"custom-proxy-model", cagoProvider.ThinkingMedium},
	}

	for _, tc := range cases {
		t.Run(tc.model+"/"+string(tc.effort), func(t *testing.T) {
			var gotBody map[string]any
			var gotHeaders http.Header
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotHeaders = r.Header.Clone()
				raw, err := io.ReadAll(r.Body)
				require.NoError(t, err)
				require.NoError(t, json.Unmarshal(raw, &gotBody))
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, anthropicChatBody)
			}))
			defer srv.Close()

			entity := &ai_provider_entity.AIProvider{Type: ProtocolAnthropic, APIBase: srv.URL}
			require.NoError(t, entity.SetExtraHeaders([]ai_provider_entity.ExtraHeader{
				{Name: "X-Gateway-Session", Value: "{{session}}"},
			}))

			prov, err := BuildProvider(ProviderOptions{Entity: entity, APIKey: "test-anthropic-key", SessionID: "s-42"})
			require.NoError(t, err)
			assert.Equal(t, ProtocolAnthropic, prov.Name())

			_, err = prov.ChatCompletion(context.Background(), &cagoProvider.CompletionRequest{
				Model:    tc.model,
				Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
				Thinking: &cagoProvider.ThinkingConfig{Effort: tc.effort},
			})
			require.NoError(t, err)

			thinking, ok := gotBody["thinking"].(map[string]any)
			require.True(t, ok, "thinking must be present")
			assert.Equal(t, "adaptive", thinking["type"])
			assert.NotContains(t, thinking, "budget_tokens", "adaptive 模式不得携带 budget_tokens")

			outCfg, ok := gotBody["output_config"].(map[string]any)
			require.True(t, ok, "output_config must be present")
			assert.Equal(t, string(tc.effort), outCfg["effort"])
			assert.Equal(t, "s-42", gotHeaders.Get("X-Gateway-Session"))
		})
	}
}

func TestAnthropicAdaptive_StreamingAlsoRewritesBody(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(raw, &gotBody))

		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-sonnet-4-6\",\"content\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":0}}}\n\n")
		_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n")
		_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\n")
		_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
		_, _ = io.WriteString(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n")
		_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	prov := newAnthropicProvider(srv.URL, "test-anthropic-key", nil)
	ch, err := prov.ChatStream(context.Background(), &cagoProvider.CompletionRequest{
		Model:    "claude-sonnet-4-6",
		Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
		Thinking: &cagoProvider.ThinkingConfig{Effort: cagoProvider.ThinkingHigh},
	})
	require.NoError(t, err)

	var text string
	for chunk := range ch {
		require.NoError(t, chunk.Err)
		text += chunk.ContentDelta
	}
	assert.Equal(t, "ok", text)

	thinking := gotBody["thinking"].(map[string]any)
	assert.Equal(t, "adaptive", thinking["type"])
	outCfg := gotBody["output_config"].(map[string]any)
	assert.Equal(t, "high", outCfg["effort"])
}

func TestAnthropicAdaptive_LegacyModelsKeepEnabledBudgetAndValidMaxTokens(t *testing.T) {
	cases := []struct {
		name      string
		model     string
		effort    cagoProvider.ThinkingEffort
		maxTokens int
	}{
		{"claude-sonnet-4-5 default max_tokens", "claude-sonnet-4-5", cagoProvider.ThinkingLow, 0},
		{"claude-3-7-sonnet with small max_tokens bumped", "claude-3-7-sonnet-20250219", cagoProvider.ThinkingMedium, 512},
		{"claude-opus-4-1 with explicit 2048", "claude-opus-4-1", cagoProvider.ThinkingHigh, 2048},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var gotBody map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, err := io.ReadAll(r.Body)
				require.NoError(t, err)
				require.NoError(t, json.Unmarshal(raw, &gotBody))
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, anthropicChatBody)
			}))
			defer srv.Close()

			prov := newAnthropicProvider(srv.URL, "test-anthropic-key", nil)
			req := &cagoProvider.CompletionRequest{
				Model:    tc.model,
				Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
				Thinking: &cagoProvider.ThinkingConfig{Effort: tc.effort},
			}
			if tc.maxTokens > 0 {
				mt := tc.maxTokens
				req.MaxTokens = &mt
			}

			_, err := prov.ChatCompletion(context.Background(), req)
			require.NoError(t, err)

			thinking, ok := gotBody["thinking"].(map[string]any)
			require.True(t, ok, "legacy model must keep thinking object")
			assert.Equal(t, "enabled", thinking["type"])
			budget, ok := thinking["budget_tokens"].(float64)
			require.True(t, ok)
			assert.GreaterOrEqual(t, budget, float64(1024))

			maxTok, ok := gotBody["max_tokens"].(float64)
			require.True(t, ok)
			assert.Greater(t, maxTok, budget, "Anthropic 要求 max_tokens 必须严格大于 budget_tokens")
			assert.NotContains(t, gotBody, "output_config", "老模型不得发送 output_config")
		})
	}
}

func TestAnthropicAdaptive_DisabledSendsNeitherThinkingNorOutputConfig(t *testing.T) {
	cases := []struct {
		name     string
		thinking *cagoProvider.ThinkingConfig
	}{
		{"nil Thinking", nil},
		{"none effort", &cagoProvider.ThinkingConfig{Effort: "none"}},
		{"empty effort", &cagoProvider.ThinkingConfig{Effort: ""}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var gotBody map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, err := io.ReadAll(r.Body)
				require.NoError(t, err)
				require.NoError(t, json.Unmarshal(raw, &gotBody))
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, anthropicChatBody)
			}))
			defer srv.Close()

			prov := newAnthropicProvider(srv.URL, "test-anthropic-key", nil)
			_, err := prov.ChatCompletion(context.Background(), &cagoProvider.CompletionRequest{
				Model:    "claude-sonnet-4-6",
				Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
				Thinking: tc.thinking,
			})
			require.NoError(t, err)

			assert.NotContains(t, gotBody, "thinking")
			assert.NotContains(t, gotBody, "output_config")
		})
	}
}

func TestRewriteAnthropicThinkingBody_PreservesExistingOutputConfigFields(t *testing.T) {
	input := `{"model":"claude-sonnet-4-6","max_tokens":4096,"thinking":{"type":"enabled","budget_tokens":4096},"output_config":{"format":{"type":"json_schema"}}}`
	out, changed := rewriteAnthropicThinkingBody([]byte(input), "xhigh")
	require.True(t, changed)

	var got map[string]any
	require.NoError(t, json.Unmarshal(out, &got))

	assert.Equal(t, map[string]any{"type": "adaptive"}, got["thinking"])
	outCfg := got["output_config"].(map[string]any)
	assert.Equal(t, "xhigh", outCfg["effort"])
	assert.Equal(t, map[string]any{"type": "json_schema"}, outCfg["format"], "已有 output_config 字段必须保留")
}
