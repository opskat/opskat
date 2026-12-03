package runner

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/cago-frame/agents/agent"
	cagoProvider "github.com/cago-frame/agents/provider"
	"github.com/cago-frame/agents/provider/providertest"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
)

func TestProtocolRegistry(t *testing.T) {
	t.Run("LookupProtocol maps empty string to openai", func(t *testing.T) {
		desc, ok := LookupProtocol("")
		require.True(t, ok)
		assert.Equal(t, ProtocolOpenAI, desc.ID)
		assert.Equal(t, "https://api.openai.com/v1", desc.DefaultAPIBase)
		assert.False(t, desc.SupportsMaxReasoning)
		assert.NotNil(t, desc.Build)
		assert.NotNil(t, desc.FetchModels)
	})

	t.Run("LookupProtocol resolves all registered protocols", func(t *testing.T) {
		cases := []struct {
			id         string
			defaultURL string
			maxReason  bool
		}{
			{ProtocolOpenAI, "https://api.openai.com/v1", false},
			{ProtocolOpenAIResponses, "https://api.openai.com/v1", false},
			{ProtocolAnthropic, "https://api.anthropic.com", true},
		}
		for _, tc := range cases {
			desc, ok := LookupProtocol(tc.id)
			require.True(t, ok, tc.id)
			assert.Equal(t, tc.id, desc.ID)
			assert.Equal(t, tc.defaultURL, desc.DefaultAPIBase)
			assert.Equal(t, tc.maxReason, desc.SupportsMaxReasoning)
			assert.True(t, SupportedProtocol(tc.id))
		}
	})

	t.Run("unknown protocol rejected by LookupProtocol, SupportedProtocol, BuildProvider, FetchModels", func(t *testing.T) {
		_, ok := LookupProtocol("gemini")
		assert.False(t, ok)
		assert.False(t, SupportedProtocol("gemini"))

		_, err := BuildProvider(ProviderOptions{
			Entity: &ai_provider_entity.AIProvider{Type: "gemini"},
			APIKey: "sk-test",
		})
		require.Error(t, err)

		_, err = FetchModels(FetchModelsOptions{
			ProviderType: "gemini",
			APIKey:       "sk-test",
		})
		require.Error(t, err)
	})

	t.Run("FetchModels for openai_responses reuses /models endpoint", func(t *testing.T) {
		var gotPath string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotPath = r.URL.Path
			assert.Equal(t, "Bearer sk-resp", r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[{"id":"gpt-5.4"},{"id":"gpt-4o"}]}`)
		}))
		defer srv.Close()

		models, err := FetchModels(FetchModelsOptions{
			ProviderType: ProtocolOpenAIResponses,
			APIBase:      srv.URL,
			APIKey:       "sk-resp",
		})
		require.NoError(t, err)
		assert.Equal(t, "/models", gotPath)
		assert.Equal(t, []ModelInfo{{ID: "gpt-4o"}, {ID: "gpt-5.4"}}, models)
	})
}

func TestNormalizeReasoningEffort(t *testing.T) {
	cases := []struct {
		protocol string
		effort   string
		want     string
	}{
		{"unknown", "high", ""},
		{ProtocolOpenAI, "", ""},
		{ProtocolOpenAI, "none", ""},
		{ProtocolOpenAI, "off", ""},
		{ProtocolOpenAI, " OFF ", ""},
		{ProtocolOpenAI, "low", "low"},
		{ProtocolOpenAI, "medium", "medium"},
		{ProtocolOpenAI, "high", "high"},
		{ProtocolOpenAI, "xhigh", "xhigh"},
		{ProtocolOpenAI, "max", "high"},
		{ProtocolOpenAI, "ultra", ""},
		{"", "max", "high"},
		{"", "medium", "medium"},
		{ProtocolOpenAIResponses, "low", "low"},
		{ProtocolOpenAIResponses, "xhigh", "xhigh"},
		{ProtocolOpenAIResponses, "max", "high"},
		{ProtocolOpenAIResponses, "none", ""},
		{ProtocolAnthropic, "low", "low"},
		{ProtocolAnthropic, "medium", "medium"},
		{ProtocolAnthropic, "high", "high"},
		{ProtocolAnthropic, "xhigh", "xhigh"},
		{ProtocolAnthropic, "max", "max"},
		{ProtocolAnthropic, "MAX", "max"},
		{ProtocolAnthropic, "off", ""},
		{ProtocolAnthropic, "bogus", ""},
	}
	for _, tc := range cases {
		got := NormalizeReasoningEffort(tc.protocol, tc.effort)
		assert.Equal(t, tc.want, got, "protocol=%q effort=%q", tc.protocol, tc.effort)
	}
}

func TestBuildSystem_ReasoningEffortOverrideAndFallback(t *testing.T) {
	runAndCaptureThinking := func(t *testing.T, cfg SystemConfig) *cagoProvider.ThinkingConfig {
		t.Helper()
		mock := providertest.New().QueueStream(
			cagoProvider.StreamChunk{ContentDelta: "ok"},
			cagoProvider.StreamChunk{FinishReason: cagoProvider.FinishStop},
		)
		cfg.Provider = mock
		cfg.Cwd = t.TempDir()
		sys, err := BuildSystem(context.Background(), cfg)
		require.NoError(t, err)
		defer func() { _ = sys.Close(context.Background()) }()

		conv := agent.LoadConversation("conv-reasoning-test", nil)
		r := sys.Agent().Runner(conv)
		defer func() { _ = r.Close() }()

		events, err := r.Send(context.Background(), "hi")
		require.NoError(t, err)
		for range events {
		}
		recv := mock.Received()
		require.Len(t, recv, 1)
		return recv[0].Thinking
	}

	t.Run("explicit ReasoningEffort=none disables entity reasoning", func(t *testing.T) {
		got := runAndCaptureThinking(t, SystemConfig{
			ProviderEntity: &ai_provider_entity.AIProvider{
				Type:             ProtocolAnthropic,
				ReasoningEnabled: true,
				ReasoningEffort:  "high",
			},
			ReasoningEffort: "none",
		})
		assert.Nil(t, got)
	})

	t.Run("explicit ReasoningEffort enables and normalizes max->high on non-anthropic", func(t *testing.T) {
		got := runAndCaptureThinking(t, SystemConfig{
			ProviderEntity: &ai_provider_entity.AIProvider{
				Type:             ProtocolOpenAIResponses,
				ReasoningEnabled: false,
			},
			ReasoningEffort: "max",
		})
		require.NotNil(t, got)
		assert.Equal(t, cagoProvider.ThinkingHigh, got.Effort)
	})

	t.Run("empty ReasoningEffort falls back to ProviderEntity config", func(t *testing.T) {
		got := runAndCaptureThinking(t, SystemConfig{
			ProviderEntity: &ai_provider_entity.AIProvider{
				Type:             ProtocolAnthropic,
				ReasoningEnabled: true,
				ReasoningEffort:  "max",
			},
			ReasoningEffort: "",
		})
		require.NotNil(t, got)
		assert.Equal(t, cagoProvider.ThinkingMax, got.Effort)
	})
}

func TestTestConnection_Validation(t *testing.T) {
	ctx := context.Background()

	err := TestConnection(ctx, ProviderOptions{Entity: nil, APIKey: "sk-1"}, "gpt-4o", "")
	require.Error(t, err)

	err = TestConnection(ctx, ProviderOptions{
		Entity: &ai_provider_entity.AIProvider{Type: ProtocolOpenAI},
		APIKey: "sk-1",
	}, "   ", "")
	require.Error(t, err)

	err = TestConnection(ctx, ProviderOptions{
		Entity: &ai_provider_entity.AIProvider{Type: ProtocolOpenAI},
		APIKey: "  ",
	}, "gpt-4o", "")
	require.Error(t, err)

	err = TestConnection(ctx, ProviderOptions{
		Entity: &ai_provider_entity.AIProvider{Type: "unsupported"},
		APIKey: "sk-1",
	}, "m1", "")
	require.Error(t, err)
}

func TestTestConnection_SuccessAndFailure(t *testing.T) {
	t.Run("openai_responses success without thinking uses max_output_tokens=16 and expands session header", func(t *testing.T) {
		var gotBody map[string]any
		var gotSession string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotSession = r.Header.Get("X-Opencode-Session")
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"resp_1","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"pong"}]}]}`)
		}))
		defer srv.Close()

		entity := &ai_provider_entity.AIProvider{Type: ProtocolOpenAIResponses, APIBase: srv.URL}
		require.NoError(t, entity.SetExtraHeaders([]ai_provider_entity.ExtraHeader{
			{Name: "x-opencode-session", Value: "{{session}}"},
		}))

		err := TestConnection(context.Background(), ProviderOptions{Entity: entity, APIKey: "sk-test"}, "gpt-5.4", "none")
		require.NoError(t, err)
		assert.Equal(t, "gpt-5.4", gotBody["model"])
		assert.Equal(t, float64(16), gotBody["max_output_tokens"])
		assert.NotContains(t, gotBody, "reasoning")
		assert.NotEmpty(t, gotSession)
		assert.NotContains(t, gotSession, "{{session}}")
	})

	t.Run("openai_responses with reasoning sends normalized effort", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"resp_1","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"pong"}]}]}`)
		}))
		defer srv.Close()

		entity := &ai_provider_entity.AIProvider{Type: ProtocolOpenAIResponses, APIBase: srv.URL}
		err := TestConnection(context.Background(), ProviderOptions{Entity: entity, APIKey: "sk-test"}, "gpt-5.4", "max")
		require.NoError(t, err)
		reasoning := gotBody["reasoning"].(map[string]any)
		assert.Equal(t, "high", reasoning["effort"])
		assert.Equal(t, "auto", reasoning["summary"])
	})

	t.Run("anthropic adaptive and legacy thinking test connections", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotBody = nil
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, anthropicChatBody)
		}))
		defer srv.Close()

		entity := &ai_provider_entity.AIProvider{Type: ProtocolAnthropic, APIBase: srv.URL}

		require.NoError(t, TestConnection(context.Background(), ProviderOptions{Entity: entity, APIKey: "sk-ant"}, "claude-sonnet-4-6", "max"))
		assert.Equal(t, map[string]any{"type": "adaptive"}, gotBody["thinking"])
		assert.Equal(t, map[string]any{"effort": "max"}, gotBody["output_config"])

		require.NoError(t, TestConnection(context.Background(), ProviderOptions{Entity: entity, APIKey: "sk-ant"}, "claude-sonnet-4-5", "low"))
		thinking := gotBody["thinking"].(map[string]any)
		assert.Equal(t, "enabled", thinking["type"])
		assert.Greater(t, gotBody["max_tokens"].(float64), thinking["budget_tokens"].(float64))
		assert.NotContains(t, gotBody, "output_config")
	})

	t.Run("returns ProviderError when upstream rejects credentials", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":{"message":"invalid api key"}}`)
		}))
		defer srv.Close()

		entity := &ai_provider_entity.AIProvider{Type: ProtocolOpenAIResponses, APIBase: srv.URL}
		err := TestConnection(context.Background(), ProviderOptions{Entity: entity, APIKey: "sk-bad"}, "gpt-5.4", "")
		var pe *cagoProvider.ProviderError
		require.ErrorAs(t, err, &pe)
		assert.Equal(t, http.StatusUnauthorized, pe.StatusCode)
	})
}

func TestFetchModels_ParsesDisplayName(t *testing.T) {
	t.Run("anthropic parses display_name and clears identical display_name", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, "/v1/models", r.URL.Path)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[{"id":"claude-sonnet-4-6","display_name":"Claude Sonnet 4.6"},{"id":"claude-raw","display_name":"claude-raw"}]}`)
		}))
		defer srv.Close()

		models, err := FetchModels(FetchModelsOptions{
			ProviderType: ProtocolAnthropic,
			APIBase:      srv.URL,
			APIKey:       "sk-ant",
		})
		require.NoError(t, err)
		assert.Equal(t, []ModelInfo{
			{ID: "claude-raw", DisplayName: ""},
			{ID: "claude-sonnet-4-6", DisplayName: "Claude Sonnet 4.6"},
		}, models)
	})

	t.Run("openai parses display_name or name when provided", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, "/models", r.URL.Path)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[{"id":"gpt-5.4","name":"GPT-5.4"},{"id":"o3","display_name":"OpenAI o3"},{"id":"gpt-4o"}]}`)
		}))
		defer srv.Close()

		models, err := FetchModels(FetchModelsOptions{
			ProviderType: ProtocolOpenAIResponses,
			APIBase:      srv.URL,
			APIKey:       "sk-oai",
		})
		require.NoError(t, err)
		assert.Equal(t, []ModelInfo{
			{ID: "gpt-4o", DisplayName: ""},
			{ID: "gpt-5.4", DisplayName: "GPT-5.4"},
			{ID: "o3", DisplayName: "OpenAI o3"},
		}, models)
	})
}
