package runner

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/pkg/netproxy"
)

// ModelInfo 从 API 返回的模型信息（ID 为请求名称，DisplayName 为可选显示名称）。
type ModelInfo struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName,omitempty"`
}

// FetchModelsOptions 拉取模型列表的入参。
type FetchModelsOptions struct {
	ProviderType string
	APIBase      string
	APIKey       string
	// ExtraHeaders 该 Provider 配置的自定义请求头。拉列表不属于任何会话，
	// 值里的 {{session}} 展开为一次性随机标识：要求会话头的网关照样能返回列表，
	// 又不给对端留一个可以跨次跟踪的固定标识。
	ExtraHeaders []ai_provider_entity.ExtraHeader
}

// FetchModels 从 API 获取可用模型列表
func FetchModels(opts FetchModelsOptions) ([]ModelInfo, error) {
	desc, ok := LookupProtocol(opts.ProviderType)
	if !ok {
		return nil, fmt.Errorf("不支持的 provider 类型: %s", opts.ProviderType)
	}
	headers := resolveExtraHeaders(opts.ExtraHeaders, oneOffSessionID())
	return desc.FetchModels(opts.APIBase, opts.APIKey, headers)
}

// applyExtraHeaders 在鉴权头之后写，Set 覆盖同名值；保留头已在 IPC 边界拒掉，
// 这里不会出现自定义头挤掉鉴权头的情况。
func applyExtraHeaders(req *http.Request, headers map[string]string) {
	for name, value := range headers {
		req.Header.Set(name, value)
	}
}

// newModelsClient 拉模型列表用的 client：走进程级代理设置，15 秒超时。
func newModelsClient() *http.Client {
	return &http.Client{Transport: netproxy.Transport(), Timeout: 15 * time.Second}
}

func fetchOpenAIModels(apiBase, apiKey string, headers map[string]string) ([]ModelInfo, error) {
	if apiBase == "" {
		apiBase = defaultOpenAIAPIBase
	}
	apiBase = strings.TrimRight(apiBase, "/")

	req, err := http.NewRequest("GET", apiBase+"/models", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	applyExtraHeaders(req, headers)

	client := newModelsClient()
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("API error %d: %s", resp.StatusCode, string(body))
	}

	var result struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
			Name        string `json:"name"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}

	models := make([]ModelInfo, 0, len(result.Data))
	for _, m := range result.Data {
		displayName := strings.TrimSpace(m.DisplayName)
		if displayName == "" {
			displayName = strings.TrimSpace(m.Name)
		}
		if displayName == m.ID {
			displayName = ""
		}
		models = append(models, ModelInfo{ID: m.ID, DisplayName: displayName})
	}
	sort.Slice(models, func(i, j int) bool {
		return models[i].ID < models[j].ID
	})
	return models, nil
}

func fetchAnthropicModels(apiBase, apiKey string, headers map[string]string) ([]ModelInfo, error) {
	if apiBase == "" {
		apiBase = defaultAnthropicAPIBase
	}
	apiBase = strings.TrimRight(apiBase, "/")

	req, err := http.NewRequest("GET", apiBase+"/v1/models", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-api-key", apiKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	applyExtraHeaders(req, headers)

	client := newModelsClient()
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("API error %d: %s", resp.StatusCode, string(body))
	}

	var result struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}

	models := make([]ModelInfo, 0, len(result.Data))
	for _, m := range result.Data {
		displayName := strings.TrimSpace(m.DisplayName)
		if displayName == m.ID {
			displayName = ""
		}
		models = append(models, ModelInfo{ID: m.ID, DisplayName: displayName})
	}
	sort.Slice(models, func(i, j int) bool {
		return models[i].ID < models[j].ID
	})
	return models, nil
}
