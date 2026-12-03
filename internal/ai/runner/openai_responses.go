package runner

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	cagoProvider "github.com/cago-frame/agents/provider"
	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/pkg/netproxy"
)

const (
	responsesSSEScannerInitBuf = 64 * 1024
	responsesSSEScannerMaxBuf  = 4 * 1024 * 1024
	responsesMaxErrorBodyBytes = 64 * 1024
)

// openAIResponsesProvider 基于纯标准库 net/http + SSE 实现 OpenAI Responses API (/responses)。
type openAIResponsesProvider struct {
	endpoint string
	apiKey   string
	client   *http.Client
}

func newOpenAIResponsesProvider(apiBase, apiKey string, headers map[string]string) cagoProvider.Provider {
	base := strings.TrimSpace(apiBase)
	if base == "" {
		base = defaultOpenAIAPIBase
	}
	endpoint := strings.TrimRight(base, "/") + "/responses"

	rt := netproxy.Transport()
	if len(headers) > 0 {
		rt = &headerInjectingTransport{base: rt, headers: headers}
	}
	return &openAIResponsesProvider{
		endpoint: endpoint,
		apiKey:   apiKey,
		client:   &http.Client{Transport: rt},
	}
}

func (p *openAIResponsesProvider) Name() string {
	return ProtocolOpenAIResponses
}

func (p *openAIResponsesProvider) ChatCompletion(ctx context.Context, req *cagoProvider.CompletionRequest) (*cagoProvider.CompletionResponse, error) {
	payload, err := buildOpenAIResponsesRequest(req, false)
	if err != nil {
		return nil, err
	}
	resp, err := p.doRequest(ctx, payload, false)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	var apiResp responsesAPIResponse
	if err := json.NewDecoder(resp.Body).Decode(&apiResp); err != nil {
		return nil, fmt.Errorf("openai_responses: decode response: %w", err)
	}
	if apiResp.Status == "failed" && apiResp.Error != nil && apiResp.Error.Message != "" {
		return nil, formatResponsesStreamError(apiResp.Error.Code, apiResp.Error.Message)
	}
	return decodeResponsesCompletion(&apiResp), nil
}

func (p *openAIResponsesProvider) ChatStream(ctx context.Context, req *cagoProvider.CompletionRequest) (<-chan cagoProvider.StreamChunk, error) {
	payload, err := buildOpenAIResponsesRequest(req, true)
	if err != nil {
		return nil, err
	}
	//nolint:bodyclose // resp.Body is closed by consumeSSE via defer.
	resp, err := p.doRequest(ctx, payload, true)
	if err != nil {
		return nil, err
	}

	ch := make(chan cagoProvider.StreamChunk, 16)
	go p.consumeSSE(ctx, resp.Body, ch)
	return ch, nil
}

func (p *openAIResponsesProvider) doRequest(ctx context.Context, payload map[string]any, stream bool) (*http.Response, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("openai_responses: marshal request: %w", err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, p.endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("openai_responses: build request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+p.apiKey)
	if stream {
		httpReq.Header.Set("Accept", "text/event-stream")
	}

	resp, err := p.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		apiErr := parseOpenAIResponsesHTTPError(resp)
		_ = resp.Body.Close()
		return nil, apiErr
	}
	return resp, nil
}

func (p *openAIResponsesProvider) consumeSSE(ctx context.Context, body io.ReadCloser, ch chan cagoProvider.StreamChunk) {
	defer func() { _ = body.Close() }()
	defer close(ch)
	defer func() {
		if r := recover(); r != nil {
			logger.Ctx(ctx).Error("openai_responses stream panic recovered",
				zap.Any("panic", r),
				zap.Stack("stack"),
			)
			select {
			case ch <- cagoProvider.StreamChunk{Err: fmt.Errorf("openai_responses provider panic: %v", r)}:
			default:
			}
		}
	}()

	emit := func(chunk cagoProvider.StreamChunk) bool {
		select {
		case ch <- chunk:
			return true
		case <-ctx.Done():
			return false
		}
	}

	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, responsesSSEScannerInitBuf), responsesSSEScannerMaxBuf)

	state := &responsesStreamState{
		toolIndexByItem: make(map[string]int),
	}

	var eventName string
	var dataLines []string

	flushEvent := func() bool {
		if len(dataLines) == 0 {
			eventName = ""
			return true
		}
		raw := strings.TrimSpace(strings.Join(dataLines, "\n"))
		evName := eventName
		eventName = ""
		dataLines = dataLines[:0]
		if raw == "" || raw == "[DONE]" {
			return true
		}
		return state.handleEvent(evName, []byte(raw), emit)
	}

	for scanner.Scan() {
		if ctx.Err() != nil {
			return
		}
		line := scanner.Text()
		if line == "" {
			if !flushEvent() {
				return
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if rest, ok := strings.CutPrefix(line, "event:"); ok {
			eventName = strings.TrimSpace(rest)
			continue
		}
		if rest, ok := strings.CutPrefix(line, "data:"); ok {
			rest = strings.TrimPrefix(rest, " ")
			dataLines = append(dataLines, rest)
		}
	}

	if ctx.Err() != nil {
		return
	}
	if err := scanner.Err(); err != nil {
		_ = emit(cagoProvider.StreamChunk{Err: err})
		return
	}
	if !flushEvent() {
		return
	}
	if !state.terminalSeen {
		_ = emit(cagoProvider.StreamChunk{Err: io.ErrUnexpectedEOF})
		return
	}

	finalFinish := state.finalFinish
	if state.toolCounter > 0 && finalFinish == cagoProvider.FinishStop {
		finalFinish = cagoProvider.FinishToolCalls
	}
	u := state.finalUsage
	_ = emit(cagoProvider.StreamChunk{
		FinishReason: finalFinish,
		Usage:        &u,
	})
}

type responsesStreamState struct {
	toolIndexByItem map[string]int
	toolCounter     int
	finalUsage      cagoProvider.Usage
	finalFinish     cagoProvider.FinishReason
	terminalSeen    bool
}

func (s *responsesStreamState) handleEvent(sseEvent string, raw []byte, emit func(cagoProvider.StreamChunk) bool) bool {
	var ev responsesStreamEvent
	if err := json.Unmarshal(raw, &ev); err != nil {
		// 非 JSON 或畸形事件跳过，避免因上游非标准心跳/注释帧中断整个流。
		return true
	}
	evType := ev.Type
	if evType == "" {
		evType = sseEvent
	}

	switch evType {
	case "response.output_text.delta":
		if delta, ok := unmarshalJSONString(ev.Delta); ok && delta != "" {
			return emit(cagoProvider.StreamChunk{ContentDelta: delta})
		}

	case "response.reasoning_summary_text.delta", "response.reasoning_summary.delta":
		if delta, ok := unmarshalJSONString(ev.Delta); ok && delta != "" {
			return emit(cagoProvider.StreamChunk{ThinkingDelta: &cagoProvider.ThinkingDelta{Text: delta}})
		}

	case "response.output_item.added":
		if ev.Item != nil && ev.Item.Type == "function_call" {
			idx := s.toolCounter
			s.toolCounter++
			if ev.Item.ID != "" {
				s.toolIndexByItem[ev.Item.ID] = idx
			}
			return emit(cagoProvider.StreamChunk{
				ToolCallDelta: &cagoProvider.ToolCallDelta{
					Index:     idx,
					ID:        ev.Item.CallID,
					Name:      ev.Item.Name,
					ArgsDelta: ev.Item.Arguments,
				},
			})
		}

	case "response.function_call_arguments.delta":
		idx, ok := s.toolIndexByItem[ev.ItemID]
		if !ok {
			idx = s.toolCounter
			s.toolCounter++
			if ev.ItemID != "" {
				s.toolIndexByItem[ev.ItemID] = idx
			}
		}
		if delta, ok := unmarshalJSONString(ev.Delta); ok && delta != "" {
			return emit(cagoProvider.StreamChunk{
				ToolCallDelta: &cagoProvider.ToolCallDelta{
					Index:     idx,
					ArgsDelta: delta,
				},
			})
		}

	case "response.completed":
		s.terminalSeen = true
		if ev.Response != nil {
			s.finalUsage = fromResponsesUsage(ev.Response.Usage)
			s.finalFinish = fromResponsesStatus(ev.Response)
			if hasResponsesRefusal(ev.Response.Output) {
				s.finalFinish = cagoProvider.FinishContentFilter
			} else if hasResponsesFunctionCall(ev.Response.Output) && s.finalFinish == cagoProvider.FinishStop {
				s.finalFinish = cagoProvider.FinishToolCalls
			}
		} else {
			s.finalFinish = cagoProvider.FinishStop
		}

	case "response.incomplete":
		s.terminalSeen = true
		if ev.Response != nil {
			s.finalUsage = fromResponsesUsage(ev.Response.Usage)
			s.finalFinish = fromResponsesStatus(ev.Response)
		} else {
			s.finalFinish = cagoProvider.FinishLength
		}

	case "response.failed":
		var code, msg string
		if ev.Response != nil && ev.Response.Error != nil {
			code = ev.Response.Error.Code
			msg = ev.Response.Error.Message
		}
		if msg == "" {
			msg = "stream failed"
		}
		_ = emit(cagoProvider.StreamChunk{Err: formatResponsesStreamError(code, msg)})
		return false

	case "error":
		code := ev.Code
		msg := ev.Message
		if msg == "" && ev.Error != nil {
			msg = ev.Error.Message
			if code == "" {
				code = ev.Error.Code
			}
		}
		if msg == "" {
			msg = "stream error"
		}
		_ = emit(cagoProvider.StreamChunk{Err: formatResponsesStreamError(code, msg)})
		return false
	}

	return true
}

// -------- request building --------

func buildOpenAIResponsesRequest(req *cagoProvider.CompletionRequest, stream bool) (map[string]any, error) {
	body := map[string]any{
		"model":  req.Model,
		"stream": stream,
	}

	var instructions []string
	var input []any

	for _, m := range req.Messages {
		switch m.Role {
		case cagoProvider.RoleSystem:
			if m.Content != "" {
				instructions = append(instructions, m.Content)
			}
		case cagoProvider.RoleUser:
			parts := buildResponsesUserContent(m)
			if len(parts) == 0 {
				continue
			}
			input = append(input, map[string]any{
				"type":    "message",
				"role":    "user",
				"content": parts,
			})
		case cagoProvider.RoleAssistant:
			if m.Content != "" {
				input = append(input, map[string]any{
					"type": "message",
					"role": "assistant",
					"content": []map[string]any{
						{"type": "output_text", "text": m.Content},
					},
				})
			}
			for _, tc := range m.ToolCalls {
				args := tc.Function.Arguments
				if args == "" {
					args = "{}"
				}
				input = append(input, map[string]any{
					"type":      "function_call",
					"call_id":   tc.ID,
					"name":      tc.Function.Name,
					"arguments": args,
				})
			}
		case cagoProvider.RoleTool:
			input = append(input, map[string]any{
				"type":    "function_call_output",
				"call_id": m.ToolCallID,
				"output":  m.Content,
			})
		default:
			return nil, fmt.Errorf("openai_responses: unsupported role %q", m.Role)
		}
	}

	if len(instructions) > 0 {
		body["instructions"] = strings.Join(instructions, "\n\n")
	}
	if len(input) > 0 {
		body["input"] = input
	}

	tools, err := buildResponsesTools(req.Tools)
	if err != nil {
		return nil, err
	}
	if len(tools) > 0 {
		body["tools"] = tools
	}

	if req.ToolChoice != nil {
		tc, terr := buildResponsesToolChoice(req.ToolChoice)
		if terr != nil {
			return nil, terr
		}
		body["tool_choice"] = tc
	}

	if req.MaxTokens != nil && *req.MaxTokens > 0 {
		body["max_output_tokens"] = *req.MaxTokens
	}

	if req.ResponseFormat != nil {
		textCfg, ferr := buildResponsesTextConfig(req.ResponseFormat)
		if ferr != nil {
			return nil, ferr
		}
		body["text"] = textCfg
	}

	hasReasoning := false
	if req.Thinking != nil && req.Thinking.Effort != "" {
		if effort := NormalizeReasoningEffort(ProtocolOpenAIResponses, string(req.Thinking.Effort)); effort != "" {
			hasReasoning = true
			body["reasoning"] = map[string]any{
				"effort":  effort,
				"summary": "auto",
			}
		}
	}

	if !hasReasoning {
		if req.Temperature != nil {
			body["temperature"] = float64(*req.Temperature)
		}
		if req.TopP != nil {
			body["top_p"] = float64(*req.TopP)
		}
	}

	return body, nil
}

func buildResponsesUserContent(m cagoProvider.Message) []map[string]any {
	if len(m.MultiContent) == 0 {
		if m.Content == "" {
			return nil
		}
		return []map[string]any{
			{"type": "input_text", "text": m.Content},
		}
	}
	parts := make([]map[string]any, 0, len(m.MultiContent))
	for _, part := range m.MultiContent {
		switch part.Type {
		case cagoProvider.MessagePartText:
			if part.Text == "" {
				continue
			}
			parts = append(parts, map[string]any{
				"type": "input_text",
				"text": part.Text,
			})
		case cagoProvider.MessagePartImage:
			if part.Image == nil {
				continue
			}
			url := part.Image.URL
			if url == "" && len(part.Image.Inline) > 0 {
				mt := part.Image.MediaType
				if mt == "" {
					mt = "image/png"
				}
				url = "data:" + mt + ";base64," + base64.StdEncoding.EncodeToString(part.Image.Inline)
			}
			if url == "" {
				continue
			}
			parts = append(parts, map[string]any{
				"type":      "input_image",
				"image_url": url,
				"detail":    "auto",
			})
		}
	}
	return parts
}

func buildResponsesTools(tools []cagoProvider.Tool) ([]map[string]any, error) {
	if len(tools) == 0 {
		return nil, nil
	}
	out := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		if t.Function == nil {
			continue
		}
		var params map[string]any
		if len(t.Function.Parameters) > 0 {
			if err := json.Unmarshal(t.Function.Parameters, &params); err != nil {
				return nil, fmt.Errorf("openai_responses: invalid schema for tool %s: %w", t.Function.Name, err)
			}
		}
		if params == nil {
			params = map[string]any{"type": "object", "properties": map[string]any{}}
		} else if _, ok := params["properties"]; !ok {
			params["properties"] = map[string]any{}
		}
		fn := map[string]any{
			"type":       "function",
			"name":       t.Function.Name,
			"parameters": params,
		}
		if t.Function.Description != "" {
			fn["description"] = t.Function.Description
		}
		out = append(out, fn)
	}
	return out, nil
}

func buildResponsesToolChoice(tc *cagoProvider.ToolChoice) (any, error) {
	switch tc.Type {
	case "auto", "required", "none":
		return tc.Type, nil
	case "tool":
		if tc.Name == "" {
			return nil, errors.New("openai_responses: tool_choice type=tool requires Name")
		}
		return map[string]any{
			"type": "function",
			"name": tc.Name,
		}, nil
	default:
		return nil, fmt.Errorf("openai_responses: unsupported tool_choice type %q", tc.Type)
	}
}

func buildResponsesTextConfig(rf *cagoProvider.ResponseFormat) (map[string]any, error) {
	switch rf.Type {
	case cagoProvider.ResponseFormatText:
		return map[string]any{"format": map[string]any{"type": "text"}}, nil
	case cagoProvider.ResponseFormatJSONObject:
		return map[string]any{"format": map[string]any{"type": "json_object"}}, nil
	case cagoProvider.ResponseFormatJSONSchema:
		if rf.Schema == nil {
			return nil, errors.New("openai_responses: response_format json_schema requires Schema")
		}
		var schema map[string]any
		if len(rf.Schema.Schema) > 0 {
			if err := json.Unmarshal(rf.Schema.Schema, &schema); err != nil {
				return nil, fmt.Errorf("openai_responses: invalid json_schema: %w", err)
			}
		}
		format := map[string]any{
			"type":   "json_schema",
			"name":   rf.Schema.Name,
			"schema": schema,
		}
		if rf.Schema.Description != "" {
			format["description"] = rf.Schema.Description
		}
		if rf.Schema.Strict {
			format["strict"] = true
		}
		return map[string]any{"format": format}, nil
	default:
		return nil, fmt.Errorf("openai_responses: unsupported response_format type %q", rf.Type)
	}
}

// -------- response / error wire models --------

type responsesAPIResponse struct {
	ID                string                      `json:"id"`
	Status            string                      `json:"status"`
	Error             *responsesAPIErrorDetail    `json:"error"`
	IncompleteDetails *responsesIncompleteDetails `json:"incomplete_details"`
	Output            []responsesOutputItem       `json:"output"`
	Usage             responsesUsage              `json:"usage"`
}

type responsesAPIErrorDetail struct {
	Code    string `json:"code"`
	Type    string `json:"type"`
	Message string `json:"message"`
}

type responsesIncompleteDetails struct {
	Reason string `json:"reason"`
}

type responsesOutputItem struct {
	ID        string                 `json:"id"`
	Type      string                 `json:"type"`
	Role      string                 `json:"role"`
	Status    string                 `json:"status"`
	Content   []responsesContentPart `json:"content"`
	Summary   []responsesSummaryPart `json:"summary"`
	CallID    string                 `json:"call_id"`
	Name      string                 `json:"name"`
	Arguments string                 `json:"arguments"`
}

type responsesContentPart struct {
	Type    string `json:"type"`
	Text    string `json:"text"`
	Refusal string `json:"refusal"`
}

type responsesSummaryPart struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type responsesUsage struct {
	InputTokens        int `json:"input_tokens"`
	OutputTokens       int `json:"output_tokens"`
	TotalTokens        int `json:"total_tokens"`
	InputTokensDetails struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"input_tokens_details"`
	OutputTokensDetails struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"output_tokens_details"`
}

type responsesStreamEvent struct {
	Type     string                   `json:"type"`
	ItemID   string                   `json:"item_id"`
	Delta    json.RawMessage          `json:"delta"`
	Item     *responsesOutputItem     `json:"item"`
	Response *responsesAPIResponse    `json:"response"`
	Code     string                   `json:"code"`
	Message  string                   `json:"message"`
	Error    *responsesAPIErrorDetail `json:"error"`
}

func decodeResponsesCompletion(apiResp *responsesAPIResponse) *cagoProvider.CompletionResponse {
	out := &cagoProvider.CompletionResponse{
		Role:         cagoProvider.RoleAssistant,
		Usage:        fromResponsesUsage(apiResp.Usage),
		FinishReason: fromResponsesStatus(apiResp),
	}
	var contentBuilder strings.Builder
	for _, item := range apiResp.Output {
		switch item.Type {
		case "message":
			for _, part := range item.Content {
				switch part.Type {
				case "output_text":
					contentBuilder.WriteString(part.Text)
				case "refusal":
					out.FinishReason = cagoProvider.FinishContentFilter
				}
			}
		case "reasoning":
			for _, s := range item.Summary {
				if s.Text != "" {
					out.Thinking = append(out.Thinking, cagoProvider.ThinkingBlock{Text: s.Text})
				}
			}
		case "function_call":
			args := item.Arguments
			if args == "" {
				args = "{}"
			}
			out.ToolCalls = append(out.ToolCalls, cagoProvider.ToolCall{
				ID:   item.CallID,
				Type: cagoProvider.ToolTypeFunction,
				Function: cagoProvider.ToolCallFunction{
					Name:      item.Name,
					Arguments: args,
				},
			})
		}
	}
	out.Content = contentBuilder.String()
	if len(out.ToolCalls) > 0 && out.FinishReason == cagoProvider.FinishStop {
		out.FinishReason = cagoProvider.FinishToolCalls
	}
	return out
}

func fromResponsesUsage(u responsesUsage) cagoProvider.Usage {
	return cagoProvider.Usage{
		PromptTokens:     u.InputTokens,
		CompletionTokens: u.OutputTokens,
		TotalTokens:      u.TotalTokens,
		ReasoningTokens:  u.OutputTokensDetails.ReasoningTokens,
		CachedTokens:     u.InputTokensDetails.CachedTokens,
	}
}

func fromResponsesStatus(r *responsesAPIResponse) cagoProvider.FinishReason {
	switch r.Status {
	case "completed", "":
		return cagoProvider.FinishStop
	case "incomplete":
		if r.IncompleteDetails != nil {
			switch r.IncompleteDetails.Reason {
			case "max_output_tokens":
				return cagoProvider.FinishLength
			case "content_filter":
				return cagoProvider.FinishContentFilter
			}
		}
		return cagoProvider.FinishLength
	case "failed", "cancelled": //nolint:misspell // OpenAI Responses API uses British spelling "cancelled".
		return cagoProvider.FinishContentFilter
	default:
		return cagoProvider.FinishReason(r.Status)
	}
}

func hasResponsesFunctionCall(output []responsesOutputItem) bool {
	for _, item := range output {
		if item.Type == "function_call" {
			return true
		}
	}
	return false
}

func hasResponsesRefusal(output []responsesOutputItem) bool {
	for _, item := range output {
		if item.Type != "message" {
			continue
		}
		for _, part := range item.Content {
			if part.Type == "refusal" {
				return true
			}
		}
	}
	return false
}

func unmarshalJSONString(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	return s, true
}

func parseOpenAIResponsesHTTPError(resp *http.Response) error {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, responsesMaxErrorBodyBytes))
	msg := extractResponsesErrorMessage(raw)
	if msg == "" {
		msg = http.StatusText(resp.StatusCode)
	}
	return &cagoProvider.ProviderError{
		Err:        fmt.Errorf("openai_responses API error (status %d): %s", resp.StatusCode, msg),
		RetryAfter: strings.TrimSpace(resp.Header.Get("Retry-After")),
		StatusCode: resp.StatusCode,
	}
}

func extractResponsesErrorMessage(raw []byte) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return ""
	}
	var envelope struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if err := json.Unmarshal(raw, &envelope); err == nil {
		if len(envelope.Error) > 0 {
			var detail responsesAPIErrorDetail
			if err := json.Unmarshal(envelope.Error, &detail); err == nil && detail.Message != "" {
				return detail.Message
			}
			var errStr string
			if err := json.Unmarshal(envelope.Error, &errStr); err == nil && errStr != "" {
				return errStr
			}
		}
		if envelope.Message != "" {
			return envelope.Message
		}
	}
	return trimmed
}

func formatResponsesStreamError(code, msg string) error {
	if code != "" && !strings.Contains(strings.ToLower(msg), strings.ToLower(code)) {
		return fmt.Errorf("openai_responses (%s): %s", code, msg)
	}
	return fmt.Errorf("openai_responses: %s", msg)
}
