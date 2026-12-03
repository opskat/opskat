package runner

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cago-frame/agents/agent"
	cagoProvider "github.com/cago-frame/agents/provider"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/pkg/netproxy"
)

func TestOpenAIResponses_ChatCompletionRequestAndResponse(t *testing.T) {
	var gotPath string
	var gotAuth string
	var gotBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		raw, err := io.ReadAll(r.Body)
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(raw, &gotBody))

		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{
			"id":"resp_1",
			"status":"completed",
			"output":[
				{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"step by step"}]},
				{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"final answer"}]},
				{"type":"function_call","id":"fc_1","call_id":"call_42","name":"exec","arguments":"{\"cmd\":\"uptime\"}"}
			],
			"usage":{
				"input_tokens":120,
				"input_tokens_details":{"cached_tokens":40},
				"output_tokens":35,
				"output_tokens_details":{"reasoning_tokens":15},
				"total_tokens":155
			}
		}`)
	}))
	defer srv.Close()

	p := newOpenAIResponsesProvider(srv.URL+"/v1/", "sk-resp-key", nil)
	assert.Equal(t, ProtocolOpenAIResponses, p.Name())

	maxTok := 512
	temp := float32(0.7)
	inlineImg := []byte{0x89, 0x50, 0x4e, 0x47}
	resp, err := p.ChatCompletion(context.Background(), &cagoProvider.CompletionRequest{
		Model: "gpt-5.4",
		Messages: []cagoProvider.Message{
			{Role: cagoProvider.RoleSystem, Content: "sys-1"},
			{Role: cagoProvider.RoleSystem, Content: "sys-2"},
			{
				Role: cagoProvider.RoleUser,
				MultiContent: []cagoProvider.MessagePart{
					{Type: cagoProvider.MessagePartText, Text: "inspect this"},
					{Type: cagoProvider.MessagePartImage, Image: &cagoProvider.MessageImage{URL: "https://example.com/a.png"}},
					{Type: cagoProvider.MessagePartImage, Image: &cagoProvider.MessageImage{Inline: inlineImg, MediaType: "image/png"}},
				},
			},
			{
				Role:    cagoProvider.RoleAssistant,
				Content: "checking",
				ToolCalls: []cagoProvider.ToolCall{{
					ID:   "call_prev",
					Type: cagoProvider.ToolTypeFunction,
					Function: cagoProvider.ToolCallFunction{
						Name:      "ls",
						Arguments: `{"path":"/tmp"}`,
					},
				}},
			},
			{Role: cagoProvider.RoleTool, ToolCallID: "call_prev", Content: "file.txt"},
		},
		Tools: []cagoProvider.Tool{{
			Type: cagoProvider.ToolTypeFunction,
			Function: &cagoProvider.FunctionDefinition{
				Name:        "exec",
				Description: "run command",
				Parameters:  json.RawMessage(`{"type":"object"}`),
			},
		}},
		MaxTokens:   &maxTok,
		Temperature: &temp,
		Thinking:    &cagoProvider.ThinkingConfig{Effort: cagoProvider.ThinkingXHigh},
	})
	require.NoError(t, err)

	assert.Equal(t, "/v1/responses", gotPath)
	assert.Equal(t, "Bearer sk-resp-key", gotAuth)
	assert.Equal(t, "gpt-5.4", gotBody["model"])
	assert.Equal(t, false, gotBody["stream"])
	assert.Equal(t, "sys-1\n\nsys-2", gotBody["instructions"])
	assert.Equal(t, float64(512), gotBody["max_output_tokens"])
	assert.NotContains(t, gotBody, "temperature", "推理模式下不得发送 temperature")

	reasoning, ok := gotBody["reasoning"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "xhigh", reasoning["effort"])
	assert.Equal(t, "auto", reasoning["summary"])

	input, ok := gotBody["input"].([]any)
	require.True(t, ok)
	require.Len(t, input, 4)

	userMsg := input[0].(map[string]any)
	assert.Equal(t, "user", userMsg["role"])
	parts := userMsg["content"].([]any)
	require.Len(t, parts, 3)
	assert.Equal(t, "input_text", parts[0].(map[string]any)["type"])
	assert.Equal(t, "input_image", parts[1].(map[string]any)["type"])
	assert.Equal(t, "https://example.com/a.png", parts[1].(map[string]any)["image_url"])
	assert.Equal(t, "data:image/png;base64,"+base64.StdEncoding.EncodeToString(inlineImg), parts[2].(map[string]any)["image_url"])

	assistantMsg := input[1].(map[string]any)
	assert.Equal(t, "assistant", assistantMsg["role"])
	fcItem := input[2].(map[string]any)
	assert.Equal(t, "function_call", fcItem["type"])
	assert.Equal(t, "call_prev", fcItem["call_id"])
	assert.Equal(t, "ls", fcItem["name"])
	toolOut := input[3].(map[string]any)
	assert.Equal(t, "function_call_output", toolOut["type"])
	assert.Equal(t, "call_prev", toolOut["call_id"])
	assert.Equal(t, "file.txt", toolOut["output"])

	tools := gotBody["tools"].([]any)
	require.Len(t, tools, 1)
	toolDef := tools[0].(map[string]any)
	assert.Equal(t, "function", toolDef["type"])
	assert.Equal(t, "exec", toolDef["name"])
	assert.NotContains(t, toolDef, "function")
	params := toolDef["parameters"].(map[string]any)
	assert.Contains(t, params, "properties", "缺少 properties 时应补空对象兼容中转代理")

	assert.Equal(t, "final answer", resp.Content)
	require.Len(t, resp.Thinking, 1)
	assert.Equal(t, "step by step", resp.Thinking[0].Text)
	require.Len(t, resp.ToolCalls, 1)
	assert.Equal(t, "call_42", resp.ToolCalls[0].ID)
	assert.Equal(t, "exec", resp.ToolCalls[0].Function.Name)
	assert.Equal(t, `{"cmd":"uptime"}`, resp.ToolCalls[0].Function.Arguments)
	assert.Equal(t, cagoProvider.FinishToolCalls, resp.FinishReason)
	assert.Equal(t, cagoProvider.Usage{
		PromptTokens:     120,
		CompletionTokens: 35,
		ReasoningTokens:  15,
		CachedTokens:     40,
		TotalTokens:      155,
	}, resp.Usage)
}

func TestOpenAIResponses_TemperatureSentOnlyWithoutReasoning(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"resp_1","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}`)
	}))
	defer srv.Close()

	p := newOpenAIResponsesProvider(srv.URL, "sk-test", nil)
	temp := float32(0.3)
	zeroTok := 0
	_, err := p.ChatCompletion(context.Background(), &cagoProvider.CompletionRequest{
		Model:       "gpt-4o",
		Messages:    []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
		Temperature: &temp,
		MaxTokens:   &zeroTok,
	})
	require.NoError(t, err)
	assert.InDelta(t, 0.3, gotBody["temperature"], 1e-4)
	assert.NotContains(t, gotBody, "reasoning")
	assert.NotContains(t, gotBody, "max_output_tokens", "MaxTokens<=0 时不得写 max_output_tokens")
}

func TestOpenAIResponses_ChatStream_TextReasoningAndToolCalls(t *testing.T) {
	largeChunk := strings.Repeat("A", 128*1024) // 验证大行（>64KB 默认 bufio.Scanner 限制）不被截断

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		require.NoError(t, json.Unmarshal(raw, &body))
		assert.Equal(t, true, body["stream"])
		assert.Equal(t, "text/event-stream", r.Header.Get("Accept"))

		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		writeEvent := func(event, payload string) {
			_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, payload)
			if flusher != nil {
				flusher.Flush()
			}
		}

		writeEvent("response.reasoning_summary_text.delta", `{"type":"response.reasoning_summary_text.delta","delta":"thinking "}`)
		writeEvent("response.reasoning_summary_text.delta", `{"type":"response.reasoning_summary_text.delta","delta":"hard"}`)
		writeEvent("response.output_text.delta", fmt.Sprintf(`{"type":"response.output_text.delta","delta":%q}`, "hello "))
		writeEvent("response.output_text.delta", fmt.Sprintf(`{"type":"response.output_text.delta","delta":%q}`, largeChunk))
		writeEvent("response.output_item.added", `{"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"exec","arguments":""}}`)
		writeEvent("response.output_item.added", `{"type":"response.output_item.added","item":{"id":"fc_2","type":"function_call","call_id":"call_2","name":"read","arguments":""}}`)
		writeEvent("response.function_call_arguments.delta", `{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"cmd\":"}`)
		writeEvent("response.function_call_arguments.delta", `{"type":"response.function_call_arguments.delta","item_id":"fc_2","delta":"{\"path\":\"/etc/hosts\"}"}`)
		writeEvent("response.function_call_arguments.delta", `{"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"\"ls\"}"}`)
		writeEvent("response.completed", `{"type":"response.completed","response":{"id":"resp_stream","status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"exec","arguments":"{\"cmd\":\"ls\"}"}],"usage":{"input_tokens":50,"input_tokens_details":{"cached_tokens":10},"output_tokens":20,"output_tokens_details":{"reasoning_tokens":8},"total_tokens":70}}}`)
	}))
	defer srv.Close()

	p := newOpenAIResponsesProvider(srv.URL, "sk-test", nil)
	ch, err := p.ChatStream(context.Background(), &cagoProvider.CompletionRequest{
		Model:    "gpt-5.4",
		Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "run"}},
	})
	require.NoError(t, err)

	var content strings.Builder
	var thinking strings.Builder
	toolNames := map[int]string{}
	toolIDs := map[int]string{}
	toolArgs := map[int]*strings.Builder{}
	var finalUsage *cagoProvider.Usage
	var finalFinish cagoProvider.FinishReason

	for chunk := range ch {
		require.NoError(t, chunk.Err)
		content.WriteString(chunk.ContentDelta)
		if chunk.ThinkingDelta != nil {
			thinking.WriteString(chunk.ThinkingDelta.Text)
		}
		if chunk.ToolCallDelta != nil {
			idx := chunk.ToolCallDelta.Index
			if chunk.ToolCallDelta.ID != "" {
				toolIDs[idx] = chunk.ToolCallDelta.ID
			}
			if chunk.ToolCallDelta.Name != "" {
				toolNames[idx] = chunk.ToolCallDelta.Name
			}
			if chunk.ToolCallDelta.ArgsDelta != "" {
				if toolArgs[idx] == nil {
					toolArgs[idx] = &strings.Builder{}
				}
				_, _ = toolArgs[idx].WriteString(chunk.ToolCallDelta.ArgsDelta)
			}
		}
		if chunk.Usage != nil {
			finalUsage = chunk.Usage
		}
		if chunk.FinishReason != "" {
			finalFinish = chunk.FinishReason
		}
	}

	assert.Equal(t, "thinking hard", thinking.String())
	assert.Equal(t, "hello "+largeChunk, content.String())
	assert.Equal(t, map[int]string{0: "call_1", 1: "call_2"}, toolIDs)
	assert.Equal(t, map[int]string{0: "exec", 1: "read"}, toolNames)
	assert.Equal(t, `{"cmd":"ls"}`, toolArgs[0].String())
	assert.Equal(t, `{"path":"/etc/hosts"}`, toolArgs[1].String())
	assert.Equal(t, cagoProvider.FinishToolCalls, finalFinish)
	require.NotNil(t, finalUsage)
	assert.Equal(t, cagoProvider.Usage{
		PromptTokens:     50,
		CompletionTokens: 20,
		ReasoningTokens:  8,
		CachedTokens:     10,
		TotalTokens:      70,
	}, *finalUsage)
}

func TestOpenAIResponses_ChatStream_ErrorAndFailedEvents(t *testing.T) {
	cases := []struct {
		name       string
		sse        string
		wantSubstr string
	}{
		{
			name:       "response.failed",
			sse:        "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"server_error\",\"message\":\"upstream exploded\"}}}\n\n",
			wantSubstr: "upstream exploded",
		},
		{
			name:       "error event",
			sse:        "event: error\ndata: {\"type\":\"error\",\"code\":\"rate_limit_exceeded\",\"message\":\"quota reached\"}\n\n",
			wantSubstr: "quota reached",
		},
		{
			name:       "premature EOF before completion",
			sse:        "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n",
			wantSubstr: "unexpected EOF",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, tc.sse)
			}))
			defer srv.Close()

			p := newOpenAIResponsesProvider(srv.URL, "sk-test", nil)
			ch, err := p.ChatStream(context.Background(), &cagoProvider.CompletionRequest{
				Model:    "gpt-5.4",
				Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
			})
			require.NoError(t, err)

			var gotErr error
			for chunk := range ch {
				if chunk.Err != nil {
					gotErr = chunk.Err
				}
			}
			require.Error(t, gotErr)
			assert.Contains(t, gotErr.Error(), tc.wantSubstr)
		})
	}
}

func TestOpenAIResponses_HTTPErrorsWrappedAsProviderError(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		retryAfter string
		body       string
		wantMsg    string
	}{
		{
			name:    "400 bad request",
			status:  http.StatusBadRequest,
			body:    `{"error":{"message":"invalid model parameter","type":"invalid_request_error"}}`,
			wantMsg: "invalid model parameter",
		},
		{
			name:       "429 rate limit with Retry-After",
			status:     http.StatusTooManyRequests,
			retryAfter: "7",
			body:       `{"error":{"message":"rate limit exceeded","code":"rate_limit_exceeded"}}`,
			wantMsg:    "rate limit exceeded",
		},
		{
			name:       "503 service unavailable",
			status:     http.StatusServiceUnavailable,
			retryAfter: "2",
			body:       `{"error":{"message":"no upstream channel"}}`,
			wantMsg:    "no upstream channel",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if tc.retryAfter != "" {
					w.Header().Set("Retry-After", tc.retryAfter)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer srv.Close()

			p := newOpenAIResponsesProvider(srv.URL, "sk-test", nil)
			req := &cagoProvider.CompletionRequest{
				Model:    "gpt-5.4",
				Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
			}

			_, err := p.ChatCompletion(context.Background(), req)
			var pe *cagoProvider.ProviderError
			require.ErrorAs(t, err, &pe)
			assert.Equal(t, tc.status, pe.StatusCode)
			assert.Equal(t, tc.retryAfter, pe.RetryAfter)
			assert.Contains(t, pe.Error(), fmt.Sprintf("%d", tc.status))
			assert.Contains(t, pe.Error(), tc.wantMsg)

			_, streamErr := p.ChatStream(context.Background(), req)
			var streamPE *cagoProvider.ProviderError
			require.ErrorAs(t, streamErr, &streamPE)
			assert.Equal(t, tc.status, streamPE.StatusCode)
			assert.Equal(t, tc.retryAfter, streamPE.RetryAfter)
		})
	}
}

func TestOpenAIResponses_503TriggersCagoRetry(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if hits.Add(1) == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":{"message":"temporarily unavailable"}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"recovered\"}\n\n")
		_, _ = io.WriteString(w, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":5,\"output_tokens\":2,\"total_tokens\":7}}}\n\n")
	}))
	defer srv.Close()

	entity := &ai_provider_entity.AIProvider{
		Type:    ProtocolOpenAIResponses,
		APIBase: srv.URL,
		Model:   "gpt-5.4",
	}
	sys, err := BuildSystem(context.Background(), SystemConfig{
		ProviderEntity: entity,
		APIKey:         "sk-test",
		Cwd:            t.TempDir(),
		Model:          "gpt-5.4",
	})
	require.NoError(t, err)
	defer func() { _ = sys.Close(context.Background()) }()

	conv := agent.LoadConversation(fmt.Sprintf("resp-retry-%d", time.Now().UnixNano()), nil)
	r := sys.Agent().Runner(conv)
	defer func() { _ = r.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	events, err := r.Send(ctx, "hello")
	require.NoError(t, err)

	var retryCount int
	var content strings.Builder
	for ev := range events {
		if ev.Kind == agent.EventRetry {
			retryCount++
		}
		if ev.Kind == agent.EventTextDelta {
			content.WriteString(ev.Delta)
		}
		if ev.Kind == agent.EventError {
			t.Fatalf("unexpected error event: %v", ev.Error)
		}
	}
	assert.Equal(t, int32(2), hits.Load())
	assert.Equal(t, 1, retryCount)
	assert.Equal(t, "recovered", content.String())
}

func TestOpenAIResponses_ExtraHeadersAndNetproxy(t *testing.T) {
	t.Run("sends resolved ExtraHeaders without clobbering Authorization", func(t *testing.T) {
		var gotHeader http.Header
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotHeader = r.Header.Clone()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"resp_1","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}`)
		}))
		defer srv.Close()

		entity := &ai_provider_entity.AIProvider{Type: ProtocolOpenAIResponses, APIBase: srv.URL}
		require.NoError(t, entity.SetExtraHeaders([]ai_provider_entity.ExtraHeader{
			{Name: "x-opencode-session", Value: "{{session}}"},
			{Name: "X-Custom", Value: "v1"},
		}))

		p, err := BuildProvider(ProviderOptions{Entity: entity, APIKey: "sk-resp", SessionID: "sess-xyz"})
		require.NoError(t, err)

		_, err = p.ChatCompletion(context.Background(), &cagoProvider.CompletionRequest{
			Model:    "gpt-5.4",
			Messages: []cagoProvider.Message{{Role: cagoProvider.RoleUser, Content: "hi"}},
		})
		require.NoError(t, err)
		assert.Equal(t, "sess-xyz", gotHeader.Get("X-Opencode-Session"))
		assert.Equal(t, "v1", gotHeader.Get("X-Custom"))
		assert.Equal(t, "Bearer sk-resp", gotHeader.Get("Authorization"))
	})

	t.Run("routes through netproxy custom proxy", func(t *testing.T) {
		respBody := `{"id":"resp_1","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}`
		rec := setupProxyEnv(t, netproxy.ModeCustom, respBody)

		entity := &ai_provider_entity.AIProvider{
			Type:    ProtocolOpenAIResponses,
			APIBase: "http://" + providerHost + "/v1",
		}
		require.NoError(t, entity.SetExtraHeaders([]ai_provider_entity.ExtraHeader{{Name: "X-Trace", Value: "p1"}}))

		err := chatOnce(entity, "gpt-5.4")
		require.NoError(t, err)
		reqs := rec.Requests()
		require.NotEmpty(t, reqs)
		assert.Contains(t, reqs[0].Target, providerHost)
	})

	t.Run("direct mode bypasses recording proxy", func(t *testing.T) {
		rec := setupProxyEnv(t, netproxy.ModeDirect, `{}`)
		entity := &ai_provider_entity.AIProvider{
			Type:    ProtocolOpenAIResponses,
			APIBase: "http://" + providerHost + "/v1",
		}
		err := chatOnce(entity, "gpt-5.4")
		require.Error(t, err)
		assert.False(t, errors.Is(err, context.Canceled))
		assert.Empty(t, rec.Requests())
	})
}
