package extension_svc

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/internal/service/credential_svc"
	"github.com/opskat/opskat/pkg/extension"
)

const fakeAPIKey = "sk-fake-never-leaks" //nolint:gosec // G101: 测试用的假密钥，只用于断言不泄露

// modelServer serves an OpenAI-compatible chat completion and records the
// request it got.
type modelServer struct {
	*httptest.Server
	auth   string
	header string
	body   map[string]any
	hits   int
}

func newModelServer(t *testing.T, status int, answer string) *modelServer {
	t.Helper()
	s := &modelServer{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.hits++
		s.body = nil
		s.auth = r.Header.Get("Authorization")
		s.header = r.Header.Get("X-Team")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &s.body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if status != http.StatusOK {
			_, _ = w.Write([]byte(`{"error":{"message":"nope"}}`))
			return
		}
		out, _ := json.Marshal(map[string]any{
			"id": "x", "object": "chat.completion", "model": "gpt-a",
			"choices": []any{map[string]any{"index": 0, "finish_reason": "stop",
				"message": map[string]any{"role": "assistant", "content": answer}}},
		})
		_, _ = w.Write(out)
	}))
	t.Cleanup(s.Close)
	return s
}

func useProvider(t *testing.T, apiBase string) {
	t.Helper()
	prevCred := credential_svc.Default()
	credential_svc.SetDefault(credential_svc.New("ai-caller-test", []byte("0123456789abcdef")))
	t.Cleanup(func() { credential_svc.SetDefault(prevCred) })
	enc, err := credential_svc.Default().Encrypt(fakeAPIKey)
	require.NoError(t, err)
	p := &ai_provider_entity.AIProvider{
		ID: 3, Type: "openai", APIBase: apiBase, APIKey: enc,
		ExtraHeaders: `[{"name":"X-Team","value":"ops"}]`,
	}
	require.NoError(t, p.SetModels([]ai_provider_entity.ProviderModel{{ID: "gpt-a"}}))

	old := ai_provider_repo.AIProvider()
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(old) })
	repo := mock_ai_provider_repo.NewMockAIProviderRepo(gomock.NewController(t))
	ai_provider_repo.RegisterAIProvider(repo)
	repo.EXPECT().Find(gomock.Any(), int64(3)).Return(p, nil).AnyTimes()
	repo.EXPECT().Find(gomock.Any(), gomock.Any()).Return(nil, gorm.ErrRecordNotFound).AnyTimes()
}

func call(ctx context.Context, req extension.ModelRequest) extension.ModelAnswer {
	return modelCaller{}.CallModel(ctx, "reviewer", req)
}

func goodRequest() extension.ModelRequest {
	return extension.ModelRequest{Model: "3:gpt-a", System: "SYS", User: "USR"}
}

func TestCallModelSendsPromptsWithProviderConfigAndCapsTokens(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "the answer")
	useProvider(t, srv.URL)

	req := goodRequest()
	req.MaxTokens = 100000
	ans := call(context.Background(), req)

	assert.Equal(t, extension.ModelAnswer{Text: "the answer"}, ans)
	assert.Equal(t, "Bearer "+fakeAPIKey, srv.auth)
	assert.Equal(t, "ops", srv.header)
	assert.Equal(t, "gpt-a", srv.body["model"])
	msgs := srv.body["messages"].([]any)
	require.Len(t, msgs, 2)
	assert.Equal(t, "SYS", msgs[0].(map[string]any)["content"])
	assert.Equal(t, "USR", msgs[1].(map[string]any)["content"])
	assert.EqualValues(t, modelCallMaxTokens, tokenLimit(srv.body))
}

// System is optional: a call without one sends the user message alone, not an
// empty system message (which OpenAI-compatible services refuse for its missing
// content).
func TestCallModelWithoutSystemSendsOnlyTheUserMessage(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "ok")
	useProvider(t, srv.URL)

	req := goodRequest()
	req.System = ""
	ans := call(context.Background(), req)

	assert.Equal(t, extension.ModelAnswer{Text: "ok"}, ans)
	msgs := srv.body["messages"].([]any)
	require.Len(t, msgs, 1)
	assert.Equal(t, map[string]any{"role": "user", "content": "USR"}, msgs[0])
}

func TestCallModelKeepsASmallerRequestedCap(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "ok")
	useProvider(t, srv.URL)

	req := goodRequest()
	req.MaxTokens = 64
	call(context.Background(), req)

	assert.EqualValues(t, 64, tokenLimit(srv.body))
}

func tokenLimit(body map[string]any) any {
	if v, ok := body["max_completion_tokens"]; ok {
		return v
	}
	return body["max_tokens"]
}

func TestCallModelReasoningEffortIsNormalizedPerProtocol(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "ok")
	useProvider(t, srv.URL)

	req := goodRequest()
	req.ReasoningEffort = "high"
	call(context.Background(), req)
	assert.Equal(t, "high", srv.body["reasoning_effort"])

	req.ReasoningEffort = ""
	call(context.Background(), req)
	assert.NotContains(t, srv.body, "reasoning_effort")
}

func TestCallModelFailureReasons(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		model  string
		want   string
	}{
		"401":              {http.StatusUnauthorized, "3:gpt-a", "invalid_api_key"},
		"403":              {http.StatusForbidden, "3:gpt-a", "invalid_api_key"},
		"500":              {http.StatusInternalServerError, "3:gpt-a", "unavailable"},
		"429":              {http.StatusTooManyRequests, "3:gpt-a", "unavailable"},
		"empty ref":        {http.StatusOK, "", "not_configured"},
		"malformed ref":    {http.StatusOK, "gpt-a", "not_configured"},
		"missing provider": {http.StatusOK, "9:gpt-a", "not_configured"},
		"model not under":  {http.StatusOK, "3:other", "not_configured"},
	} {
		t.Run(name, func(t *testing.T) {
			srv := newModelServer(t, tc.status, "ok")
			useProvider(t, srv.URL)
			req := goodRequest()
			req.Model = tc.model

			ans := call(context.Background(), req)

			assert.Equal(t, extension.ModelAnswer{Reason: tc.want}, ans)
		})
	}
}

func TestCallModelNotConfiguredContactsNoProvider(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "ok")
	useProvider(t, srv.URL)

	req := goodRequest()
	req.Model = "3:other"
	call(context.Background(), req)

	assert.Zero(t, srv.hits)
}

func TestCallModelTimeoutAndCancellationFollowTheCallContext(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	useProvider(t, srv.URL)

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	ans := call(ctx, goodRequest())

	assert.Equal(t, extension.ModelAnswer{Reason: "timeout"}, ans)
	assert.Less(t, time.Since(start), 5*time.Second)

	cctx, ccancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, ccancel)
	start = time.Now()
	ans = call(cctx, goodRequest())
	assert.Equal(t, "unavailable", ans.Reason)
	assert.Less(t, time.Since(start), 5*time.Second)
}

func TestCallModelAnswerNeverCarriesTheKey(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "plain text")
	useProvider(t, srv.URL)

	ans := call(context.Background(), goodRequest())
	raw, err := json.Marshal(ans)
	require.NoError(t, err)
	assert.NotContains(t, string(raw), fakeAPIKey)
	assert.NotContains(t, string(raw), srv.URL)

	failing := newModelServer(t, http.StatusUnauthorized, "")
	useProvider(t, failing.URL)
	raw, err = json.Marshal(call(context.Background(), goodRequest()))
	require.NoError(t, err)
	assert.NotContains(t, string(raw), fakeAPIKey)
	assert.NotContains(t, string(raw), failing.URL)
}

func TestCallModelLogsOneLinePerCallWithoutContent(t *testing.T) {
	srv := newModelServer(t, http.StatusOK, "SECRET-ANSWER")
	useProvider(t, srv.URL)
	core, logs := observer.New(zap.DebugLevel)
	ctx := logger.WithContextLogger(context.Background(), zap.New(core))

	req := goodRequest()
	req.System, req.User = "SECRET-SYSTEM", "SECRET-USER"
	call(ctx, req)

	require.Equal(t, 1, logs.Len())
	entry := logs.All()[0]
	fields := entry.ContextMap()
	assert.Equal(t, "reviewer", fields["extension"])
	assert.EqualValues(t, 3, fields["provider_id"])
	assert.Equal(t, "gpt-a", fields["model"])
	assert.Equal(t, "ok", fields["outcome"])
	assert.Contains(t, fields, "duration")
	for _, s := range []string{"SECRET-ANSWER", "SECRET-SYSTEM", "SECRET-USER", fakeAPIKey} {
		assert.NotContains(t, entry.Message, s)
		for _, v := range fields {
			assert.NotContains(t, toString(v), s)
		}
	}

	logs.TakeAll()
	failing := newModelServer(t, http.StatusUnauthorized, "")
	useProvider(t, failing.URL)
	call(ctx, goodRequest())
	require.Equal(t, 1, logs.Len())
	assert.Equal(t, "invalid_api_key", logs.All()[0].ContextMap()["outcome"])
}

func toString(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestHostConfigWiresTheModelCaller(t *testing.T) {
	cfg := (&Service{}).HostConfig("reviewer")

	require.IsType(t, modelCaller{}, cfg.Models)
}
