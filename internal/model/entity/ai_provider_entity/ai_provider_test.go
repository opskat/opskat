package ai_provider_entity

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAIProvider_ExtraHeadersRoundTrip(t *testing.T) {
	t.Run("保留用户填写的顺序", func(t *testing.T) {
		p := &AIProvider{}
		require.NoError(t, p.SetExtraHeaders([]ExtraHeader{
			{Name: "x-opencode-session", Value: "{{session}}"},
			{Name: "X-Trace", Value: "t-9"},
			{Name: "A-Last", Value: "3"},
		}))

		got, err := p.GetExtraHeaders()
		require.NoError(t, err)
		assert.Equal(t, []ExtraHeader{
			{Name: "x-opencode-session", Value: "{{session}}"},
			{Name: "X-Trace", Value: "t-9"},
			{Name: "A-Last", Value: "3"},
		}, got)
	})

	t.Run("未配置时取出空集合而不是报错", func(t *testing.T) {
		got, err := (&AIProvider{}).GetExtraHeaders()
		require.NoError(t, err)
		assert.Empty(t, got)
	})

	t.Run("写入空集合后列仍是空串，不留 null 字面量", func(t *testing.T) {
		p := &AIProvider{ExtraHeaders: `[{"name":"X","value":"1"}]`}
		require.NoError(t, p.SetExtraHeaders(nil))
		assert.Equal(t, "", p.ExtraHeaders)
	})

	t.Run("列里是坏数据时报错，不静默当成无配置", func(t *testing.T) {
		_, err := (&AIProvider{ExtraHeaders: "{not json"}).GetExtraHeaders()
		assert.Error(t, err)
	})
}

func TestAIProvider_ModelsRoundTripAndResolved(t *testing.T) {
	t.Run("多模型保存并按原顺序回读", func(t *testing.T) {
		p := &AIProvider{Model: "gpt-4o"}
		want := []ProviderModel{
			{ID: "gpt-4o", MaxOutputTokens: 16384, ContextWindow: 128000},
			{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
			{ID: "gpt-4.1-mini"},
		}
		require.NoError(t, p.SetModels(want))

		got, err := p.GetModels()
		require.NoError(t, err)
		assert.Equal(t, want, got)

		resolved, err := p.ResolvedModels()
		require.NoError(t, err)
		assert.Equal(t, want, resolved)
	})

	t.Run("空切片写成空串而不是 null", func(t *testing.T) {
		p := &AIProvider{Models: `[{"id":"gpt-4o"}]`}
		require.NoError(t, p.SetModels(nil))
		assert.Equal(t, "", p.Models)

		got, err := p.GetModels()
		require.NoError(t, err)
		assert.Empty(t, got)
	})

	t.Run("老数据 Models 为空且 Model 非空时 ResolvedModels 自动回退", func(t *testing.T) {
		p := &AIProvider{
			Model:           "claude-sonnet-4-6",
			MaxOutputTokens: 8192,
			ContextWindow:   200000,
		}
		got, err := p.ResolvedModels()
		require.NoError(t, err)
		assert.Equal(t, []ProviderModel{
			{ID: "claude-sonnet-4-6", MaxOutputTokens: 8192, ContextWindow: 200000},
		}, got)
	})

	t.Run("Models 与 Model 均为空时返回空切片", func(t *testing.T) {
		got, err := (&AIProvider{}).ResolvedModels()
		require.NoError(t, err)
		assert.Empty(t, got)
	})

	t.Run("列里是坏 JSON 时 GetModels 与 ResolvedModels 均报错", func(t *testing.T) {
		p := &AIProvider{Model: "gpt-4o", Models: "{corrupt"}
		_, err := p.GetModels()
		assert.Error(t, err)
		_, err = p.ResolvedModels()
		assert.Error(t, err)
	})
}
