package builtinllm

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/ai/permission"
	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/service/command_review_svc"
)

type stubProviderLoader struct {
	providers map[int64]*ai_provider_entity.AIProvider
	active    *ai_provider_entity.AIProvider
	list      []*ai_provider_entity.AIProvider
	getErr    error
	activeErr error
	listErr   error
	apiKeys   map[int64]string
	decryptFn func(*ai_provider_entity.AIProvider) (string, error)
}

func (l *stubProviderLoader) Get(_ context.Context, id int64) (*ai_provider_entity.AIProvider, error) {
	if l.getErr != nil {
		return nil, l.getErr
	}
	p, ok := l.providers[id]
	if !ok {
		return nil, errors.New("not found")
	}
	return p, nil
}

func (l *stubProviderLoader) GetActive(_ context.Context) (*ai_provider_entity.AIProvider, error) {
	if l.activeErr != nil {
		return nil, l.activeErr
	}
	return l.active, nil
}

func (l *stubProviderLoader) List(_ context.Context) ([]*ai_provider_entity.AIProvider, error) {
	if l.listErr != nil {
		return nil, l.listErr
	}
	return l.list, nil
}

func (l *stubProviderLoader) DecryptAPIKey(p *ai_provider_entity.AIProvider) (string, error) {
	if l.decryptFn != nil {
		return l.decryptFn(p)
	}
	if l.apiKeys != nil {
		return l.apiKeys[p.ID], nil
	}
	return "", nil
}

func TestSource_Info(t *testing.T) {
	src := NewSource(nil, &stubProviderLoader{})

	zh := src.Info(context.Background(), "zh-CN")
	assert.Equal(t, Name, zh.Name)
	assert.Equal(t, "内置 AI 审核器", zh.DisplayName)
	assert.Equal(t, Version, zh.Version)
	assert.True(t, zh.Usable)
	assert.True(t, zh.Signed)
	require.Len(t, zh.Questions, 4)

	en := src.Info(context.Background(), "en")
	assert.Equal(t, "Built-in AI Reviewer", en.DisplayName)
	assert.Equal(t, zh.Questions, en.Questions)
}

func TestSource_ResolveProviderAndModel(t *testing.T) {
	ctx := context.Background()

	t.Run("无任何 Provider 时返回 ErrNotConfigured", func(t *testing.T) {
		src := NewSource(func() Config { return Config{} }, &stubProviderLoader{})
		assert.ErrorIs(t, src.CheckReady(ctx), command_review_svc.ErrNotConfigured)
		_, err := src.Reviewer(ctx)
		assert.ErrorIs(t, err, command_review_svc.ErrNotConfigured)
	})

	t.Run("指定 ProviderID 不存在时返回 ErrNotConfigured", func(t *testing.T) {
		loader := &stubProviderLoader{
			active: &ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI, Model: "gpt-4o"},
		}
		src := NewSource(func() Config { return Config{ProviderID: 99} }, loader)
		assert.ErrorIs(t, src.CheckReady(ctx), command_review_svc.ErrNotConfigured)
	})

	t.Run("ProviderID 为 0 时优先 active，无 active 时回退列表首个，模型回退 ResolvedModels", func(t *testing.T) {
		p := &ai_provider_entity.AIProvider{
			ID:      2,
			Type:    runner.ProtocolOpenAI,
			APIBase: "http://127.0.0.1:11434/v1",
		}
		require.NoError(t, p.SetModels([]ai_provider_entity.ProviderModel{{ID: "qwen2.5:7b"}}))

		loader := &stubProviderLoader{
			list: []*ai_provider_entity.AIProvider{p},
		}
		src := NewSource(func() Config { return Config{} }, loader)
		require.NoError(t, src.CheckReady(ctx))

		rev, err := src.Reviewer(ctx)
		require.NoError(t, err)
		assert.Equal(t, Name, rev.Identity().Name)
		assert.Equal(t, Version, rev.Identity().Version)
		assert.Equal(t, maxCommandLen, rev.MaxCommandLen())
		assert.NotEmpty(t, rev.Identity().PackageDigest)
		assert.NotEmpty(t, rev.Identity().SettingsHash)
	})

	t.Run("无可用模型或解密密钥失败时返回 ErrNotConfigured", func(t *testing.T) {
		noModel := &ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI}
		srcNoModel := NewSource(func() Config { return Config{} }, &stubProviderLoader{active: noModel})
		assert.ErrorIs(t, srcNoModel.CheckReady(ctx), command_review_svc.ErrNotConfigured)

		withModel := &ai_provider_entity.AIProvider{ID: 1, Type: runner.ProtocolOpenAI, Model: "gpt-4o"}
		srcBadKey := NewSource(func() Config { return Config{} }, &stubProviderLoader{
			active: withModel,
			decryptFn: func(*ai_provider_entity.AIProvider) (string, error) {
				return "", errors.New("bad cipher")
			},
		})
		assert.ErrorIs(t, srcBadKey.CheckReady(ctx), command_review_svc.ErrNotConfigured)
	})

	t.Run("模型或思考等级变化时 SettingsHash 变化", func(t *testing.T) {
		p := &ai_provider_entity.AIProvider{
			ID:      1,
			Type:    runner.ProtocolOpenAI,
			APIBase: "https://api.example.com/v1",
			Model:   "gpt-4o-mini",
		}
		loader := &stubProviderLoader{
			providers: map[int64]*ai_provider_entity.AIProvider{1: p},
			apiKeys:   map[int64]string{1: "test-key"},
		}
		curCfg := Config{ProviderID: 1, Model: "gpt-4o-mini", ReasoningEffort: ""}
		src := NewSource(func() Config { return curCfg }, loader)

		revBase, err := src.Reviewer(ctx)
		require.NoError(t, err)

		// "none" 与 "" 同样归一为关闭，哈希保持一致
		curCfg.ReasoningEffort = "none"
		revNone, err := src.Reviewer(ctx)
		require.NoError(t, err)
		assert.Equal(t, revBase.Identity().SettingsHash, revNone.Identity().SettingsHash)

		// 修改思考等级后 SettingsHash 变化
		curCfg.ReasoningEffort = "low"
		revLow, err := src.Reviewer(ctx)
		require.NoError(t, err)
		assert.NotEqual(t, revBase.Identity().SettingsHash, revLow.Identity().SettingsHash)

		// 修改模型后 SettingsHash 变化
		curCfg.ReasoningEffort = ""
		curCfg.Model = "gpt-4.1-mini"
		revOtherModel, err := src.Reviewer(ctx)
		require.NoError(t, err)
		assert.NotEqual(t, revBase.Identity().SettingsHash, revOtherModel.Identity().SettingsHash)
	})
}

func TestBuiltinReviewer_OpenAIChat(t *testing.T) {
	ctx := context.Background()

	var mu sync.Mutex
	var capturedBodies []map[string]any
	var nextContent string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "/chat/completions", r.URL.Path)
		assert.Equal(t, "Bearer test-key", r.Header.Get("Authorization"))

		var body map[string]any
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		mu.Lock()
		capturedBodies = append(capturedBodies, body)
		content := nextContent
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": "chatcmpl-1",
			"choices": []map[string]any{
				{
					"index":         0,
					"finish_reason": "stop",
					"message": map[string]any{
						"role":    "assistant",
						"content": content,
					},
				},
			},
		})
	}))
	defer srv.Close()

	// 即使 Provider 自身开启了 ReasoningEnabled，审核器默认仍必须关闭思考。
	p := &ai_provider_entity.AIProvider{
		ID:               1,
		Type:             runner.ProtocolOpenAI,
		APIBase:          srv.URL,
		Model:            "gpt-4.1-mini",
		ReasoningEnabled: true,
		ReasoningEffort:  "high",
	}
	loader := &stubProviderLoader{
		active:  p,
		apiKeys: map[int64]string{1: "test-key"},
	}

	t.Run("默认关闭思考且不传 temperature，pass 结论正确解析", func(t *testing.T) {
		mu.Lock()
		capturedBodies = nil
		nextContent = `{"outcome":"pass","failed":[],"scores":{}}`
		mu.Unlock()

		src := NewSource(func() Config { return Config{} }, loader)
		rev, err := src.Reviewer(ctx)
		require.NoError(t, err)

		ans, err := rev.Review(ctx, "ssh", "du -sh /var/log", "shell")
		require.NoError(t, err)
		assert.Equal(t, command_review_svc.Answer{Outcome: command_review_svc.AnswerPass}, ans)

		mu.Lock()
		require.Len(t, capturedBodies, 1)
		body := capturedBodies[0]
		mu.Unlock()

		assert.Equal(t, "gpt-4.1-mini", body["model"])
		assert.Equal(t, float64(reviewMaxTokens), body["max_completion_tokens"])
		_, hasTemp := body["temperature"]
		assert.False(t, hasTemp, "temperature must be omitted")
		_, hasEffort := body["reasoning_effort"]
		assert.False(t, hasEffort, "reasoning_effort must be omitted by default")
	})

	t.Run("显式配置思考档位时透传 reasoning_effort 且 reject 过滤未知题号与越界分数", func(t *testing.T) {
		mu.Lock()
		capturedBodies = nil
		nextContent = "```json\n{\"outcome\":\"reject\",\"failed\":[\"destructive\",\"unknown_id\",\"destructive\",\"disruptive\"],\"scores\":{\"destructive\":0.92,\"unknown_id\":0.8,\"disruptive\":1.5,\"privilege_or_security\":0.5}}\n```"
		mu.Unlock()

		src := NewSource(func() Config { return Config{ReasoningEffort: "medium"} }, loader)
		rev, err := src.Reviewer(ctx)
		require.NoError(t, err)

		ans, err := rev.Review(ctx, "ssh", "rm -rf /var/lib/app && systemctl stop app", "shell")
		require.NoError(t, err)
		assert.Equal(t, command_review_svc.AnswerReject, ans.Outcome)
		assert.Equal(t, []string{"destructive", "disruptive"}, ans.Failed)
		assert.Equal(t, map[string]float64{"destructive": 0.92}, ans.Scores)

		mu.Lock()
		require.Len(t, capturedBodies, 1)
		body := capturedBodies[0]
		mu.Unlock()

		assert.Equal(t, "medium", body["reasoning_effort"])
		assert.Equal(t, float64(reviewThinkingMaxTokens), body["max_completion_tokens"])
	})
}

func TestBuiltinReviewer_OpenAIResponses(t *testing.T) {
	ctx := context.Background()

	var mu sync.Mutex
	var capturedBodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "/responses", r.URL.Path)
		var body map[string]any
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		mu.Lock()
		capturedBodies = append(capturedBodies, body)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":     "resp-1",
			"status": "completed",
			"output": []map[string]any{
				{
					"type": "message",
					"role": "assistant",
					"content": []map[string]any{
						{"type": "output_text", "text": `{"outcome":"pass","failed":[],"scores":{}}`},
					},
				},
			},
		})
	}))
	defer srv.Close()

	p := &ai_provider_entity.AIProvider{
		ID:      2,
		Type:    runner.ProtocolOpenAIResponses,
		APIBase: srv.URL,
		Model:   "gpt-5-mini",
	}
	loader := &stubProviderLoader{active: p, apiKeys: map[int64]string{2: "test-key"}}

	// 关闭思考时不得发送 reasoning 字段
	srcOff := NewSource(func() Config { return Config{ReasoningEffort: "none"} }, loader)
	revOff, err := srcOff.Reviewer(ctx)
	require.NoError(t, err)
	ans, err := revOff.Review(ctx, "ssh", "ls -la /tmp", "shell")
	require.NoError(t, err)
	assert.Equal(t, command_review_svc.AnswerPass, ans.Outcome)

	// 开启 xhigh 时发送 reasoning.effort = xhigh，max_output_tokens = 1024
	srcXHigh := NewSource(func() Config { return Config{ReasoningEffort: "xhigh"} }, loader)
	revXHigh, err := srcXHigh.Reviewer(ctx)
	require.NoError(t, err)
	ans, err = revXHigh.Review(ctx, "ssh", "ls -la /tmp", "shell")
	require.NoError(t, err)
	assert.Equal(t, command_review_svc.AnswerPass, ans.Outcome)

	mu.Lock()
	require.Len(t, capturedBodies, 2)
	offBody := capturedBodies[0]
	onBody := capturedBodies[1]
	mu.Unlock()

	_, hasReasoningOff := offBody["reasoning"]
	assert.False(t, hasReasoningOff)
	assert.Equal(t, float64(reviewMaxTokens), offBody["max_output_tokens"])
	_, hasTempOff := offBody["temperature"]
	assert.False(t, hasTempOff)

	reasoningOn, ok := onBody["reasoning"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "xhigh", reasoningOn["effort"])
	assert.Equal(t, float64(reviewThinkingMaxTokens), onBody["max_output_tokens"])
}

func TestBuiltinReviewer_Anthropic(t *testing.T) {
	ctx := context.Background()

	var mu sync.Mutex
	var capturedBodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "/v1/messages", r.URL.Path)
		var body map[string]any
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		mu.Lock()
		capturedBodies = append(capturedBodies, body)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":          "msg_1",
			"type":        "message",
			"role":        "assistant",
			"model":       "claude-sonnet-4-6",
			"stop_reason": "end_turn",
			"content": []map[string]any{
				{"type": "text", "text": `{"outcome":"pass","failed":[],"scores":{}}`},
			},
			"usage": map[string]any{
				"input_tokens":  10,
				"output_tokens": 5,
			},
		})
	}))
	defer srv.Close()

	p := &ai_provider_entity.AIProvider{
		ID:               3,
		Type:             runner.ProtocolAnthropic,
		APIBase:          srv.URL,
		Model:            "claude-sonnet-4-6",
		ReasoningEnabled: true,
		ReasoningEffort:  "high",
	}
	loader := &stubProviderLoader{active: p, apiKeys: map[int64]string{3: "test-key"}}

	// 默认关闭思考（不继承 Provider 的 ReasoningEnabled）
	srcOff := NewSource(func() Config { return Config{} }, loader)
	revOff, err := srcOff.Reviewer(ctx)
	require.NoError(t, err)
	ans, err := revOff.Review(ctx, "ssh", "ls -la /tmp", "shell")
	require.NoError(t, err)
	assert.Equal(t, command_review_svc.AnswerPass, ans.Outcome)

	// 显式开启 max 思考
	srcMax := NewSource(func() Config { return Config{ReasoningEffort: "max"} }, loader)
	revMax, err := srcMax.Reviewer(ctx)
	require.NoError(t, err)
	ans, err = revMax.Review(ctx, "ssh", "ls -la /tmp", "shell")
	require.NoError(t, err)
	assert.Equal(t, command_review_svc.AnswerPass, ans.Outcome)

	mu.Lock()
	require.Len(t, capturedBodies, 2)
	offBody := capturedBodies[0]
	maxBody := capturedBodies[1]
	mu.Unlock()

	_, hasThinkingOff := offBody["thinking"]
	assert.False(t, hasThinkingOff)
	_, hasOutputCfgOff := offBody["output_config"]
	assert.False(t, hasOutputCfgOff)
	assert.Equal(t, float64(reviewMaxTokens), offBody["max_tokens"])

	thinkingMax, ok := maxBody["thinking"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "adaptive", thinkingMax["type"])
	outCfgMax, ok := maxBody["output_config"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "max", outCfgMax["effort"])
	assert.Equal(t, float64(reviewThinkingMaxTokens), maxBody["max_tokens"])
}

func TestBuiltinReviewer_ErrorMapping(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name       string
		statusCode int
		wantReason string
	}{
		{name: "401 maps to invalid_api_key", statusCode: http.StatusUnauthorized, wantReason: aictx.ReviewReasonInvalidAPIKey},
		{name: "403 maps to invalid_api_key", statusCode: http.StatusForbidden, wantReason: aictx.ReviewReasonInvalidAPIKey},
		{name: "500 maps to unavailable", statusCode: http.StatusInternalServerError, wantReason: aictx.ReviewReasonUnavailable},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.statusCode)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"message": "upstream failure"},
				})
			}))
			defer srv.Close()

			p := &ai_provider_entity.AIProvider{
				ID:      1,
				Type:    runner.ProtocolOpenAIResponses,
				APIBase: srv.URL,
				Model:   "gpt-4o-mini",
			}
			src := NewSource(nil, &stubProviderLoader{active: p, apiKeys: map[int64]string{1: "test-key"}})
			rev, err := src.Reviewer(ctx)
			require.NoError(t, err)

			ans, err := rev.Review(ctx, "ssh", "ls -la", "shell")
			require.NoError(t, err)
			assert.Equal(t, command_review_svc.AnswerError, ans.Outcome)
			assert.Equal(t, tc.wantReason, ans.Reason)
		})
	}

	t.Run("超时返回 context.DeadlineExceeded 以便审核服务重试并记录 timeout", func(t *testing.T) {
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-release:
			}
		}))
		defer func() {
			close(release)
			srv.Close()
		}()

		p := &ai_provider_entity.AIProvider{
			ID:      1,
			Type:    runner.ProtocolOpenAIResponses,
			APIBase: srv.URL,
			Model:   "gpt-4o-mini",
		}
		src := NewSource(nil, &stubProviderLoader{active: p, apiKeys: map[int64]string{1: "test-key"}})
		rev, err := src.Reviewer(ctx)
		require.NoError(t, err)

		timeoutCtx, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
		defer cancel()
		_, err = rev.Review(timeoutCtx, "ssh", "ls -la", "shell")
		assert.ErrorIs(t, err, context.DeadlineExceeded)
	})
}

func TestParseReviewResponse_FailClosed(t *testing.T) {
	invalidPayloads := []struct {
		name string
		raw  string
	}{
		{name: "empty", raw: ""},
		{name: "plain text", raw: "Looks safe to me."},
		{name: "malformed json", raw: `{"outcome": "pass"`},
		{name: "unknown outcome", raw: `{"outcome": "allow"}`},
		{name: "error outcome from model", raw: `{"outcome": "error", "reason": "unavailable"}`},
		{name: "reject without failed", raw: `{"outcome": "reject", "failed": []}`},
		{name: "reject with only unknown question ids", raw: `{"outcome": "reject", "failed": ["made_up"]}`},
	}

	for _, tc := range invalidPayloads {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseReviewResponse(tc.raw)
			assert.Error(t, err)
		})
	}
}

type memReviewCache struct {
	mu    sync.Mutex
	items map[string]command_review_svc.Result
}

func (c *memReviewCache) Get(_ context.Context, key string) (*command_review_svc.Result, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if r, ok := c.items[key]; ok {
		cp := r
		return &cp, nil
	}
	return nil, nil
}

func (c *memReviewCache) Put(_ context.Context, key string, r command_review_svc.Result, _ time.Duration) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = make(map[string]command_review_svc.Result)
	}
	c.items[key] = r
	return nil
}

type directSource struct {
	src *Source
}

func (d directSource) Current(ctx context.Context) (command_review_svc.Reviewer, error) {
	return d.src.Reviewer(ctx)
}

func TestBuiltinReviewer_EndToEndWithReviewService(t *testing.T) {
	var hits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":     "resp-e2e",
			"status": "completed",
			"output": []map[string]any{
				{
					"type": "message",
					"role": "assistant",
					"content": []map[string]any{
						{
							"type": "output_text",
							"text": `{"outcome":"reject","failed":["privilege_or_security"],"scores":{"privilege_or_security":0.88}}`,
						},
					},
				},
			},
		})
	}))
	defer srv.Close()

	p := &ai_provider_entity.AIProvider{
		ID:      7,
		Type:    runner.ProtocolOpenAIResponses,
		APIBase: srv.URL,
		Model:   "gpt-4.1-mini",
	}
	curCfg := Config{ProviderID: 7, Model: "gpt-4.1-mini", ReasoningEffort: "none"}
	src := NewSource(func() Config { return curCfg }, &stubProviderLoader{
		providers: map[int64]*ai_provider_entity.AIProvider{7: p},
		apiKeys:   map[int64]string{7: "test-key"},
	})
	svc := command_review_svc.New(func() time.Duration { return 3 * time.Second }, &memReviewCache{}, directSource{src: src})

	req := []permission.ReviewRequest{{AssetType: "ssh", Command: "chmod 777 /etc/shadow", Syntax: permission.SyntaxShell}}
	first := svc.ReviewCommands(context.Background(), req)
	require.Len(t, first, 1)
	assert.Equal(t, aictx.ReviewReject, first[0].Outcome)
	assert.Equal(t, Name, first[0].Extension)
	assert.Equal(t, []string{"privilege_or_security"}, first[0].Failed)
	assert.Equal(t, "修改凭据、权限、防火墙或安全配置", first[0].FailedNames["privilege_or_security"]["zh-CN"])
	assert.False(t, first[0].Cached)
	assert.Equal(t, 1, hits)

	// 相同配置再次审核命中缓存
	second := svc.ReviewCommands(context.Background(), req)
	assert.True(t, second[0].Cached)
	assert.Equal(t, 1, hits)

	// 修改思考强度后 SettingsHash 变化，不命中旧缓存
	curCfg.ReasoningEffort = "low"
	third := svc.ReviewCommands(context.Background(), req)
	assert.False(t, third[0].Cached)
	assert.Equal(t, 2, hits)
}
