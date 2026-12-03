package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/cago-frame/cago/pkg/logger"
	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/conversation_repo"
	"github.com/opskat/opskat/internal/repository/conversation_repo/mock_conversation_repo"
	"github.com/opskat/opskat/internal/service/credential_svc"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
)

type providerTestLang struct{}

func (providerTestLang) Lang() string { return "en" }

// spec Decision 7（AI Provider DTO/form 测试行）：AIProviderInfo 只保留完整 apiKey，
// 删除 maskedApiKey。序列化 JSON 必须携带原始 apiKey 且不得出现 maskedApiKey 键。
func TestAIProviderInfoJSONCarriesOriginalAPIKeyAndNoMasked(t *testing.T) {
	p := &ai_provider_entity.AIProvider{
		ID:               1,
		Name:             "test",
		Type:             "openai",
		APIBase:          "https://api.openai.com/v1",
		Model:            "gpt-4o",
		ReasoningEnabled: true,
		ReasoningEffort:  "medium",
	}
	const key = "sk-abc1234567890secretXYZ"
	info, err := toProviderInfo(p, key)
	require.NoError(t, err)

	if info.APIKey != key {
		t.Fatalf("APIKey must be the original value, got %q", info.APIKey)
	}

	data, err := json.Marshal(info)
	if err != nil {
		t.Fatalf("marshal AIProviderInfo: %v", err)
	}
	raw := string(data)
	if !strings.Contains(raw, `"apiKey":"`+key+`"`) {
		t.Fatalf("AIProviderInfo JSON must carry the original apiKey, got %s", raw)
	}
	if strings.Contains(raw, "maskedApiKey") {
		t.Fatalf("AIProviderInfo JSON must not contain maskedApiKey, got %s", raw)
	}
}

func TestAIProviderQueriesReturnAPIKeyDecryptionErrors(t *testing.T) {
	oldRepo := ai_provider_repo.AIProvider()
	oldCredentialSvc := credential_svc.Default()
	t.Cleanup(func() {
		ai_provider_repo.RegisterAIProvider(oldRepo)
		credential_svc.SetDefault(oldCredentialSvc)
	})
	credential_svc.SetDefault(credential_svc.New("provider-test", make([]byte, 16)))

	provider := &ai_provider_entity.AIProvider{ID: 7, Name: "broken", APIKey: "not-base64"}
	a := &AI{ctx: context.Background(), lang: providerTestLang{}}

	t.Run("list", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(repo)
		repo.EXPECT().List(gomock.Any()).Return([]*ai_provider_entity.AIProvider{provider}, nil)

		got, err := a.ListAIProviders()

		require.ErrorContains(t, err, "解密 Provider API Key")
		require.Nil(t, got)
	})

	t.Run("active", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(repo)
		repo.EXPECT().GetActive(gomock.Any()).Return(provider, nil)

		got, err := a.GetActiveAIProvider()

		require.ErrorContains(t, err, "解密 Provider API Key")
		require.Nil(t, got)
	})
}

func TestGetActiveAIProviderReturnsLookupErrors(t *testing.T) {
	oldRepo := ai_provider_repo.AIProvider()
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(oldRepo) })

	ctrl := gomock.NewController(t)
	repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
	ai_provider_repo.RegisterAIProvider(repo)
	repo.EXPECT().GetActive(gomock.Any()).Return(nil, errors.New("database offline"))

	got, err := (&AI{ctx: context.Background(), lang: providerTestLang{}}).GetActiveAIProvider()

	require.ErrorContains(t, err, "获取激活 Provider 失败")
	require.Nil(t, got)
}

func TestInitAIProviderHandlesNoActiveProvider(t *testing.T) {
	oldRepo := ai_provider_repo.AIProvider()
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(oldRepo) })

	ctrl := gomock.NewController(t)
	repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
	ai_provider_repo.RegisterAIProvider(repo)
	repo.EXPECT().GetActive(gomock.Any()).Return(nil, nil)
	repo.EXPECT().List(gomock.Any()).Return(nil, nil)

	a := &AI{ctx: context.Background(), lang: providerTestLang{}}
	require.NotPanics(t, a.InitAIProvider)
	require.Nil(t, a.systemCfg)
}

func TestCreateConversationReturnsActiveProviderLookupError(t *testing.T) {
	oldProviderRepo := ai_provider_repo.AIProvider()
	oldConversationRepo := conversation_repo.Conversation()
	t.Cleanup(func() {
		ai_provider_repo.RegisterAIProvider(oldProviderRepo)
		conversation_repo.RegisterConversation(oldConversationRepo)
	})

	ctrl := gomock.NewController(t)
	providerRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
	ai_provider_repo.RegisterAIProvider(providerRepo)
	providerRepo.EXPECT().GetActive(gomock.Any()).Return(nil, errors.New("database offline"))
	conversation_repo.RegisterConversation(mock_conversation_repo.NewMockConversationRepo(ctrl))

	a := &AI{ctx: context.Background(), lang: providerTestLang{}, systemCfg: &runner.SystemConfig{}}
	got, err := a.CreateConversation()

	require.ErrorContains(t, err, "获取激活 Provider 失败")
	require.Nil(t, got)
}

// IPC 是边界，自定义请求头在这里做校验：用户看得见的拒绝理由必须在保存之前给出，
// 而不是等到请求发出去被网关拒。
func TestNormalizeExtraHeaders(t *testing.T) {
	t.Run("保留顺序并原样透传", func(t *testing.T) {
		got, err := normalizeExtraHeaders([]ExtraHeaderInput{
			{Name: "x-opencode-session", Value: "{{session}}"},
			{Name: "X-Trace", Value: "t-9"},
		})
		assert.NoError(t, err)
		assert.Equal(t, []ai_provider_entity.ExtraHeader{
			{Name: "x-opencode-session", Value: "{{session}}"},
			{Name: "X-Trace", Value: "t-9"},
		}, got)
	})

	t.Run("名称为空的条目被丢弃，不报错", func(t *testing.T) {
		got, err := normalizeExtraHeaders([]ExtraHeaderInput{
			{Name: "  ", Value: "ignored"},
			{Name: "X-Keep", Value: "1"},
			{Name: "", Value: ""},
		})
		assert.NoError(t, err)
		assert.Equal(t, []ai_provider_entity.ExtraHeader{{Name: "X-Keep", Value: "1"}}, got)
	})

	t.Run("名称前后空白被裁掉", func(t *testing.T) {
		got, err := normalizeExtraHeaders([]ExtraHeaderInput{{Name: "  X-Pad  ", Value: " v "}})
		assert.NoError(t, err)
		assert.Equal(t, []ai_provider_entity.ExtraHeader{{Name: "X-Pad", Value: " v "}}, got,
			"值不裁：有网关要求带空格的字面量")
	})

	t.Run("大小写不同的重名被拒绝", func(t *testing.T) {
		_, err := normalizeExtraHeaders([]ExtraHeaderInput{
			{Name: "x-opencode-session", Value: "a"},
			{Name: "X-Opencode-Session", Value: "b"},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "X-Opencode-Session")
	})

	t.Run("OpsKat 自己设置的头被拒绝", func(t *testing.T) {
		for _, name := range []string{"Authorization", "x-api-key", "ANTHROPIC-VERSION", "Content-Type"} {
			_, err := normalizeExtraHeaders([]ExtraHeaderInput{{Name: name, Value: "x"}})
			require.Error(t, err, name)
			assert.Contains(t, err.Error(), name)
		}
	})

	t.Run("未配置时得到空集合", func(t *testing.T) {
		got, err := normalizeExtraHeaders(nil)
		assert.NoError(t, err)
		assert.Empty(t, got)
	})
}

func TestNormalizeExtraHeadersRejectsUnsendableHeaders(t *testing.T) {
	t.Run("名称不是合法 HTTP token 时在保存前拒绝", func(t *testing.T) {
		_, err := normalizeExtraHeaders([]ExtraHeaderInput{{Name: "X Opencode Session", Value: "v"}})
		require.Error(t, err, "存下去只会让之后每次对话都死在 net/http: invalid header field name")
		assert.Contains(t, err.Error(), "X Opencode Session")
	})

	t.Run("值里有换行时在保存前拒绝", func(t *testing.T) {
		_, err := normalizeExtraHeaders([]ExtraHeaderInput{{Name: "X-Trace", Value: "a\r\nX-Injected: 1"}})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "X-Trace")
	})

	t.Run("展开占位符后的值仍然合法", func(t *testing.T) {
		got, err := normalizeExtraHeaders([]ExtraHeaderInput{{Name: "x-opencode-session", Value: "{{session}}"}})
		require.NoError(t, err)
		assert.Len(t, got, 1)
	})
}

func TestToProviderInfoSurfacesCorruptExtraHeaders(t *testing.T) {
	_, err := toProviderInfo(&ai_provider_entity.AIProvider{ID: 7, Type: "openai", ExtraHeaders: "{not json"}, "k")
	require.Error(t, err, "展示成\"没配过\"会诱导用户再保存一次，把库里的配置直接抹掉")
}

func TestToProviderInfoModelsResolutionAndCorruption(t *testing.T) {
	t.Run("老数据仅填 Model 时自动回填 Models 列表", func(t *testing.T) {
		p := &ai_provider_entity.AIProvider{
			ID:              3,
			Type:            runner.ProtocolOpenAI,
			Model:           "gpt-4o",
			MaxOutputTokens: 16384,
			ContextWindow:   128000,
		}
		info, err := toProviderInfo(p, "k")
		require.NoError(t, err)
		assert.Equal(t, "gpt-4o", info.Model)
		assert.Equal(t, []ProviderModelInput{
			{ID: "gpt-4o", MaxOutputTokens: 16384, ContextWindow: 128000},
		}, info.Models)
	})

	t.Run("Models 列损坏时直接报错，不静默清空", func(t *testing.T) {
		_, err := toProviderInfo(&ai_provider_entity.AIProvider{ID: 8, Type: runner.ProtocolOpenAI, Models: "{bad"}, "k")
		require.Error(t, err)
	})
}

func TestNormalizeProviderModels(t *testing.T) {
	t.Run("去空去重保留首次顺序，且 defaultModel 不在列表时插首位", func(t *testing.T) {
		model, models := normalizeProviderModels(" gpt-4.1 ", 16384, 1000000, []ProviderModelInput{
			{ID: "  "},
			{ID: " o3 ", MaxOutputTokens: 32768, ContextWindow: 200000},
			{ID: "o3", MaxOutputTokens: 100, ContextWindow: 100},
			{ID: "gpt-4o", MaxOutputTokens: 4096, ContextWindow: 128000},
		})
		assert.Equal(t, "gpt-4.1", model)
		assert.Equal(t, []ai_provider_entity.ProviderModel{
			{ID: "gpt-4.1", MaxOutputTokens: 16384, ContextWindow: 1000000},
			{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
			{ID: "gpt-4o", MaxOutputTokens: 4096, ContextWindow: 128000},
		}, models)
	})

	t.Run("defaultModel 已在列表中时不重复且保留原位置", func(t *testing.T) {
		model, models := normalizeProviderModels("o3", 8192, 128000, []ProviderModelInput{
			{ID: "gpt-4o", MaxOutputTokens: 4096},
			{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
		})
		assert.Equal(t, "o3", model)
		assert.Equal(t, []ai_provider_entity.ProviderModel{
			{ID: "gpt-4o", MaxOutputTokens: 4096},
			{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
		}, models)
	})

	t.Run("defaultModel 为空时以列表首项回填", func(t *testing.T) {
		model, models := normalizeProviderModels("", 0, 0, []ProviderModelInput{
			{ID: "claude-opus-4-6", MaxOutputTokens: 32000, ContextWindow: 200000},
			{ID: "claude-sonnet-4-6", MaxOutputTokens: 16000, ContextWindow: 200000},
		})
		assert.Equal(t, "claude-opus-4-6", model)
		assert.Len(t, models, 2)
		assert.Equal(t, "claude-opus-4-6", models[0].ID)
	})

	t.Run("两者皆空返回空串与空切片", func(t *testing.T) {
		model, models := normalizeProviderModels("  ", 0, 0, []ProviderModelInput{{ID: ""}})
		assert.Equal(t, "", model)
		assert.Empty(t, models)
	})
}

func TestNormalizeProviderReasoningConfig(t *testing.T) {
	tests := []struct {
		name        string
		protocol    string
		enabled     bool
		effort      string
		wantEnabled bool
		wantEffort  string
	}{
		{name: "openai max 降级为 high", protocol: runner.ProtocolOpenAI, enabled: true, effort: "max", wantEnabled: true, wantEffort: "high"},
		{name: "openai_responses 支持 xhigh", protocol: runner.ProtocolOpenAIResponses, enabled: false, effort: "xhigh", wantEnabled: true, wantEffort: "xhigh"},
		{name: "openai_responses max 降级为 high", protocol: runner.ProtocolOpenAIResponses, enabled: true, effort: "max", wantEnabled: true, wantEffort: "high"},
		{name: "anthropic 保留 max", protocol: runner.ProtocolAnthropic, enabled: false, effort: "max", wantEnabled: true, wantEffort: "max"},
		{name: "显式 none 覆盖 enabled", protocol: runner.ProtocolAnthropic, enabled: true, effort: "none", wantEnabled: false, wantEffort: ""},
		{name: "显式 off 覆盖 enabled", protocol: runner.ProtocolOpenAI, enabled: true, effort: "off", wantEnabled: false, wantEffort: ""},
		{name: "老数据 enabled=true 且 effort 为空回退 medium", protocol: runner.ProtocolOpenAI, enabled: true, effort: "", wantEnabled: true, wantEffort: "medium"},
		{name: "不支持的协议返回关闭", protocol: "unknown", enabled: true, effort: "high", wantEnabled: false, wantEffort: ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotEnabled, gotEffort := normalizeProviderReasoningConfig(tc.protocol, tc.enabled, tc.effort)
			assert.Equal(t, tc.wantEnabled, gotEnabled)
			assert.Equal(t, tc.wantEffort, gotEffort)
		})
	}
}

func TestCreateAndUpdateAIProvider_MultiModelsAndProtocol(t *testing.T) {
	oldRepo := ai_provider_repo.AIProvider()
	oldCredentialSvc := credential_svc.Default()
	t.Cleanup(func() {
		ai_provider_repo.RegisterAIProvider(oldRepo)
		credential_svc.SetDefault(oldCredentialSvc)
	})
	credential_svc.SetDefault(credential_svc.New("provider-test", make([]byte, 16)))

	t.Run("CreateAIProvider 保存多模型并回填默认模型", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(repo)

		var saved *ai_provider_entity.AIProvider
		repo.EXPECT().Create(gomock.Any(), gomock.Any()).DoAndReturn(
			func(_ context.Context, p *ai_provider_entity.AIProvider) error {
				p.ID = 11
				saved = p
				return nil
			},
		)

		a := &AI{ctx: context.Background(), lang: providerTestLang{}}
		info, err := a.CreateAIProvider(AIProviderInput{
			Name:    "Responses Gateway",
			Type:    runner.ProtocolOpenAIResponses,
			APIBase: "https://api.openai.com/v1",
			APIKey:  "sk-create-123",
			Models: []ProviderModelInput{
				{ID: "gpt-4.1", MaxOutputTokens: 16384, ContextWindow: 1000000},
				{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
				{ID: "gpt-4.1"},
			},
			ReasoningEffort: "xhigh",
		})
		require.NoError(t, err)
		require.NotNil(t, saved)
		assert.Equal(t, runner.ProtocolOpenAIResponses, saved.Type)
		assert.Equal(t, "gpt-4.1", saved.Model)
		assert.True(t, saved.ReasoningEnabled)
		assert.Equal(t, "xhigh", saved.ReasoningEffort)

		persistedModels, err := saved.GetModels()
		require.NoError(t, err)
		assert.Equal(t, []ai_provider_entity.ProviderModel{
			{ID: "gpt-4.1", MaxOutputTokens: 16384, ContextWindow: 1000000},
			{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
		}, persistedModels)

		assert.Equal(t, "gpt-4.1", info.Model)
		assert.Equal(t, []ProviderModelInput{
			{ID: "gpt-4.1", MaxOutputTokens: 16384, ContextWindow: 1000000},
			{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
		}, info.Models)
	})

	t.Run("CreateAIProvider 拒绝不支持的协议类型", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(repo)

		a := &AI{ctx: context.Background(), lang: providerTestLang{}}
		info, err := a.CreateAIProvider(AIProviderInput{
			Name:   "Bad",
			Type:   "unsupported_proto",
			APIKey: "sk-1",
		})
		require.ErrorContains(t, err, "不支持的 API 协议类型")
		assert.Nil(t, info)
	})

	t.Run("UpdateAIProvider 同步更新多模型并校验协议", func(t *testing.T) {
		ctrl := gomock.NewController(t)
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
		ai_provider_repo.RegisterAIProvider(repo)

		existing := &ai_provider_entity.AIProvider{ID: 5, Name: "Old", Type: runner.ProtocolOpenAI, Model: "gpt-4o"}
		repo.EXPECT().Find(gomock.Any(), int64(5)).Return(existing, nil)
		repo.EXPECT().Update(gomock.Any(), existing).Return(nil)

		a := &AI{ctx: context.Background(), lang: providerTestLang{}}
		err := a.UpdateAIProvider(5, AIProviderInput{
			Name:            "Claude",
			Type:            runner.ProtocolAnthropic,
			APIBase:         "https://api.anthropic.com",
			Model:           "claude-opus-4-6",
			MaxOutputTokens: 32000,
			ContextWindow:   200000,
			Models: []ProviderModelInput{
				{ID: "claude-sonnet-4-6", MaxOutputTokens: 16000, ContextWindow: 200000},
			},
			ReasoningEffort: "max",
		})
		require.NoError(t, err)
		assert.Equal(t, runner.ProtocolAnthropic, existing.Type)
		assert.Equal(t, "claude-opus-4-6", existing.Model)
		assert.Equal(t, "max", existing.ReasoningEffort)

		gotModels, err := existing.GetModels()
		require.NoError(t, err)
		assert.Equal(t, []ai_provider_entity.ProviderModel{
			{ID: "claude-opus-4-6", MaxOutputTokens: 32000, ContextWindow: 200000},
			{ID: "claude-sonnet-4-6", MaxOutputTokens: 16000, ContextWindow: 200000},
		}, gotModels)
	})
}

func TestTestAIProviderConnection(t *testing.T) {
	const secretKey = "sk-super-secret-do-not-log-99999"

	assertLogsNeverContainSecret := func(t *testing.T, logs *observer.ObservedLogs) {
		t.Helper()
		for _, entry := range logs.All() {
			assert.NotContains(t, entry.Message, secretKey)
			for _, f := range entry.Context {
				assert.NotContains(t, f.String, secretKey)
				if f.Interface != nil {
					assert.NotContains(t, fmt.Sprint(f.Interface), secretKey)
				}
			}
		}
	}

	t.Run("校验非法协议、空密钥、空模型与非法请求头", func(t *testing.T) {
		core, logs := observer.New(zap.DebugLevel)
		ctx := logger.WithContextLogger(context.Background(), zap.New(core))
		a := &AI{ctx: ctx, lang: providerTestLang{}}

		err := a.TestAIProviderConnection(AIProviderInput{
			Name:   "BadProto",
			Type:   "unknown_proto",
			APIKey: secretKey,
			Model:  "m1",
		})
		require.ErrorContains(t, err, "不支持的 API 协议类型")

		err = a.TestAIProviderConnection(AIProviderInput{
			Name:  "NoKey",
			Type:  runner.ProtocolOpenAI,
			Model: "gpt-4o",
		})
		require.ErrorContains(t, err, "API Key 不能为空")

		err = a.TestAIProviderConnection(AIProviderInput{
			Name:   "NoModel",
			Type:   runner.ProtocolOpenAI,
			APIKey: secretKey,
		})
		require.ErrorContains(t, err, "模型")

		err = a.TestAIProviderConnection(AIProviderInput{
			Name:         "ReservedHeader",
			Type:         runner.ProtocolOpenAI,
			APIKey:       secretKey,
			Model:        "gpt-4o",
			ExtraHeaders: []ExtraHeaderInput{{Name: "Authorization", Value: "Bearer x"}},
		})
		require.ErrorContains(t, err, "Authorization")

		assertLogsNeverContainSecret(t, logs)
	})

	t.Run("实测表单配置连通成功并记录起止日志且不泄密钥", func(t *testing.T) {
		var gotAuth, gotSession, gotModel string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotAuth = r.Header.Get("Authorization")
			gotSession = r.Header.Get("x-opencode-session")
			body, _ := io.ReadAll(r.Body)
			var payload struct {
				Model string `json:"model"`
			}
			_ = json.Unmarshal(body, &payload)
			gotModel = payload.Model
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-test","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}]}`))
		}))
		defer srv.Close()

		core, logs := observer.New(zap.DebugLevel)
		ctx := logger.WithContextLogger(context.Background(), zap.New(core))
		a := &AI{ctx: ctx, lang: providerTestLang{}}

		err := a.TestAIProviderConnection(AIProviderInput{
			Name:    "Local OpenAI",
			Type:    runner.ProtocolOpenAI,
			APIBase: srv.URL + "/v1",
			APIKey:  secretKey,
			Models:  []ProviderModelInput{{ID: "gpt-4.1"}},
			ExtraHeaders: []ExtraHeaderInput{
				{Name: "x-opencode-session", Value: "{{session}}"},
			},
		})
		require.NoError(t, err)
		assert.Equal(t, "Bearer "+secretKey, gotAuth)
		assert.NotEmpty(t, gotSession)
		assert.NotContains(t, gotSession, "{{session}}")
		assert.Equal(t, "gpt-4.1", gotModel)

		require.GreaterOrEqual(t, logs.Len(), 2)
		assert.Equal(t, "test AI provider connection start", logs.All()[0].Message)
		assert.Equal(t, "test AI provider connection end", logs.All()[logs.Len()-1].Message)
		assertLogsNeverContainSecret(t, logs)
	})

	t.Run("上游返回错误时返回友好错误并记录失败日志", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
		}))
		defer srv.Close()

		core, logs := observer.New(zap.DebugLevel)
		ctx := logger.WithContextLogger(context.Background(), zap.New(core))
		a := &AI{ctx: ctx, lang: providerTestLang{}}

		err := a.TestAIProviderConnection(AIProviderInput{
			Name:    "Unauthorized",
			Type:    runner.ProtocolOpenAI,
			APIBase: srv.URL + "/v1",
			APIKey:  secretKey,
			Model:   "gpt-4o",
		})
		require.ErrorContains(t, err, "测试连接失败")
		require.GreaterOrEqual(t, logs.Len(), 2)
		assert.Equal(t, "test AI provider connection start", logs.All()[0].Message)
		assert.Equal(t, "test AI provider connection failed", logs.All()[logs.Len()-1].Message)
		assertLogsNeverContainSecret(t, logs)
	})
}
