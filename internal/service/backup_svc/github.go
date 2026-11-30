package backup_svc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/pkg/netproxy"
)

const (
	githubClientID     = "Ov23liydPaSoHVMqecz9"
	gistBackupFilename = "opskat-backup.encrypted.json"
	// githubTokenInvalidMarker 跨 Wails IPC 传递明确的凭据失效状态。
	// 只有 GitHub API 返回 401 时才能使用；网络错误、5xx 和限流都不代表 token 失效。
	githubTokenInvalidMarker = "[GITHUB_TOKEN_INVALID]" //nolint:gosec // IPC status marker, not a credential.
	// GitHubAuthCanceledMarker 跨 Wails IPC 传递明确的授权取消标识，前端按标识识别而非匹配中文文案。
	GitHubAuthCanceledMarker = "[GITHUB_AUTH_CANCELED]" //nolint:gosec // IPC status marker, not a credential.

	// maxBackupResponseBytes bounds remote backup/API response reads (50 MiB).
	maxBackupResponseBytes = 50 << 20
	maxGistListPages       = 50
)

var (
	// ErrGitHubTokenInvalid 表示 GitHub 返回 HTTP 401（token 失效或已吊销）。
	ErrGitHubTokenInvalid = errors.New(githubTokenInvalidMarker)
	// ErrGitHubAuthCanceled 表示用户主动取消或上下文终止了 GitHub Device Flow 授权等待。
	ErrGitHubAuthCanceled = errors.New(GitHubAuthCanceledMarker)
	// ErrGistNotFound 表示要更新的 Gist 已不存在（GitHub 返回 404）。
	ErrGistNotFound = errors.New("gist not found")
)

// IsGitHubTokenInvalid reports whether err represents a GitHub HTTP 401 token invalidation.
func IsGitHubTokenInvalid(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, ErrGitHubTokenInvalid) || strings.Contains(err.Error(), githubTokenInvalidMarker)
}

// readBounded reads up to limit bytes from r and fails if the stream exceeds limit.
func readBounded(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response body exceeds maximum allowed size (%d bytes)", limit)
	}
	return data, nil
}

// 可在测试中覆盖的 base URL
var (
	githubBaseURL    = "https://github.com"
	githubAPIBaseURL = "https://api.github.com"
)

// githubHTTPClient 走进程共用外网传输（遵循网络代理设置），带明确超时避免永久挂起。
var githubHTTPClient = &http.Client{
	Timeout:   30 * time.Second,
	Transport: netproxy.Transport(),
}

// DeviceFlowInfo Device Flow 初始化返回
type DeviceFlowInfo struct {
	DeviceCode      string `json:"deviceCode"`
	UserCode        string `json:"userCode"`
	VerificationURI string `json:"verificationUri"`
	ExpiresIn       int    `json:"expiresIn"`
	Interval        int    `json:"interval"`
}

// GitHubUser GitHub 用户信息
type GitHubUser struct {
	Login     string `json:"login"`
	AvatarURL string `json:"avatarUrl"`
}

// GistInfo Gist 概要信息
type GistInfo struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	UpdatedAt   string `json:"updatedAt"`
	HTMLURL     string `json:"htmlUrl"`
}

// StartDeviceFlow 发起 GitHub Device Flow
func StartDeviceFlow() (*DeviceFlowInfo, error) {
	return StartDeviceFlowContext(context.Background())
}

// StartDeviceFlowContext 发起 GitHub Device Flow（透传 ctx）。
func StartDeviceFlowContext(ctx context.Context) (*DeviceFlowInfo, error) {
	data := url.Values{
		"client_id": {githubClientID},
		"scope":     {"gist"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, githubBaseURL+"/login/device/code", strings.NewReader(data.Encode()))
	if err != nil {
		logger.Ctx(ctx).Warn("create device code request", zap.Error(err))
		return nil, fmt.Errorf("创建请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 GitHub Device Flow 失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close response body", zap.Error(err))
		}
	}()

	body, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取响应失败: %w", err)
	}

	var result struct {
		DeviceCode      string `json:"device_code"`
		UserCode        string `json:"user_code"`
		VerificationURI string `json:"verification_uri"`
		ExpiresIn       int    `json:"expires_in"`
		Interval        int    `json:"interval"`
		Error           string `json:"error"`
		ErrorDesc       string `json:"error_description"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, fmt.Errorf("解析响应失败: %w", err)
	}
	if result.Error != "" {
		return nil, fmt.Errorf("GitHub 错误: %s", result.ErrorDesc)
	}

	interval := result.Interval
	if interval < 5 {
		interval = 5
	}

	return &DeviceFlowInfo{
		DeviceCode:      result.DeviceCode,
		UserCode:        result.UserCode,
		VerificationURI: result.VerificationURI,
		ExpiresIn:       result.ExpiresIn,
		Interval:        interval,
	}, nil
}

// PollDeviceAuth 轮询 Device Flow 授权结果，返回 access_token
func PollDeviceAuth(ctx context.Context, deviceCode string, interval int) (string, error) {
	currentInterval := time.Duration(interval) * time.Second
	ticker := time.NewTicker(currentInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return "", fmt.Errorf("%w: 授权已取消", ErrGitHubAuthCanceled)
		case <-ticker.C:
			token, slowDown, done, err := pollOnceContext(ctx, deviceCode)
			if err != nil {
				if ctx.Err() != nil {
					return "", fmt.Errorf("%w: 授权已取消", ErrGitHubAuthCanceled)
				}
				return "", err
			}
			if done {
				return token, nil
			}
			if slowDown {
				currentInterval += 5 * time.Second
				ticker.Reset(currentInterval)
			}
		}
	}
}

func pollOnce(deviceCode string) (token string, slowDown bool, done bool, err error) {
	return pollOnceContext(context.Background(), deviceCode)
}

func pollOnceContext(ctx context.Context, deviceCode string) (token string, slowDown bool, done bool, err error) {
	data := url.Values{
		"client_id":   {githubClientID},
		"device_code": {deviceCode},
		"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, githubBaseURL+"/login/oauth/access_token", strings.NewReader(data.Encode()))
	if err != nil {
		logger.Ctx(ctx).Warn("create access token request", zap.Error(err))
		return "", false, false, fmt.Errorf("创建请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return "", false, false, fmt.Errorf("请求 GitHub 失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close response body", zap.Error(err))
		}
	}()

	body, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return "", false, false, fmt.Errorf("读取响应失败: %w", err)
	}

	if resp.StatusCode != http.StatusOK {
		logger.Ctx(ctx).Warn("GitHub device auth poll non-200",
			zap.Int("status", resp.StatusCode), zap.String("body", string(body)))
		return "", false, false, fmt.Errorf("GitHub 返回 HTTP %d: %s", resp.StatusCode, string(body))
	}

	var result struct {
		AccessToken string `json:"access_token"`
		Error       string `json:"error"`
		ErrorDesc   string `json:"error_description"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		logger.Ctx(ctx).Warn("GitHub device auth poll parse error",
			zap.Error(err), zap.String("body", string(body)))
		return "", false, false, fmt.Errorf("解析响应失败: %w", err)
	}

	logger.Ctx(ctx).Info("GitHub device auth poll",
		zap.String("error", result.Error), zap.Bool("hasToken", result.AccessToken != ""))

	switch result.Error {
	case "":
		if result.AccessToken == "" {
			logger.Ctx(ctx).Warn("GitHub returned empty token", zap.String("body", string(body)))
			return "", false, false, fmt.Errorf("GitHub 返回空 token")
		}
		return result.AccessToken, false, true, nil
	case "authorization_pending":
		return "", false, false, nil
	case "slow_down":
		return "", true, false, nil
	case "expired_token":
		return "", false, false, fmt.Errorf("授权码已过期，请重新发起")
	case "access_denied":
		return "", false, false, fmt.Errorf("用户拒绝了授权")
	default:
		return "", false, false, fmt.Errorf("GitHub 错误: %s", result.ErrorDesc)
	}
}

// GetGitHubUser 获取当前用户信息
func GetGitHubUser(token string) (*GitHubUser, error) {
	return GetGitHubUserContext(context.Background(), token)
}

// GetGitHubUserContext 获取当前用户信息（透传 ctx）。
func GetGitHubUserContext(ctx context.Context, token string) (*GitHubUser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, githubAPIBaseURL+"/user", nil)
	if err != nil {
		logger.Ctx(ctx).Warn("create GitHub user request", zap.Error(err))
		return nil, fmt.Errorf("创建请求失败: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 GitHub 失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close response body", zap.Error(err))
		}
	}()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w GitHub API 错误: %d", ErrGitHubTokenInvalid, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GitHub API 错误: %d", resp.StatusCode)
	}

	body, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取用户信息失败: %w", err)
	}

	var user struct {
		Login     string `json:"login"`
		AvatarURL string `json:"avatar_url"`
	}
	if err := json.Unmarshal(body, &user); err != nil {
		return nil, fmt.Errorf("解析用户信息失败: %w", err)
	}

	return &GitHubUser{Login: user.Login, AvatarURL: user.AvatarURL}, nil
}

func validateGistID(gistID string) error {
	if gistID == "" || gistID == "." || gistID == ".." || strings.ContainsAny(gistID, `/\?&#`) || gistID != path.Base(gistID) {
		return fmt.Errorf("无效的 Gist ID: %q", gistID)
	}
	return nil
}

// CreateOrUpdateGist 创建或更新 Gist
// gistID 为空时创建新 Gist，否则更新已有 Gist
func CreateOrUpdateGist(token, gistID string, content []byte) (*GistInfo, error) {
	return CreateOrUpdateGistContext(context.Background(), token, gistID, content)
}

// CreateOrUpdateGistContext 创建或更新 Gist（透传 ctx）。
func CreateOrUpdateGistContext(ctx context.Context, token, gistID string, content []byte) (*GistInfo, error) {
	return createOrUpdateGist(ctx, token, gistID, "OpsKat Backup", content)
}

// CreateOrUpdateAutoGist 创建或更新自动备份专用的私密 Gist；描述以「OpsKat Auto Backup」开头，
// 文件名与手动 Gist 备份相同，因此会出现在现有的 Gist 恢复列表里。
func CreateOrUpdateAutoGist(token, gistID string, content []byte) (*GistInfo, error) {
	return CreateOrUpdateAutoGistContext(context.Background(), token, gistID, content)
}

// CreateOrUpdateAutoGistContext 创建或更新自动备份专用私密 Gist（透传 ctx）。
func CreateOrUpdateAutoGistContext(ctx context.Context, token, gistID string, content []byte) (*GistInfo, error) {
	return createOrUpdateGist(ctx, token, gistID, "OpsKat Auto Backup", content)
}

func createOrUpdateGist(ctx context.Context, token, gistID, descriptionPrefix string, content []byte) (*GistInfo, error) {
	body := map[string]any{
		"description": fmt.Sprintf("%s - %s", descriptionPrefix, time.Now().Format("2006-01-02 15:04")),
		"public":      false,
		"files": map[string]any{
			gistBackupFilename: map[string]string{
				"content": string(content),
			},
		},
	}
	bodyJSON, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("序列化 Gist 请求失败: %w", err)
	}

	var method, apiURL string
	if gistID == "" {
		method = http.MethodPost
		apiURL = githubAPIBaseURL + "/gists"
	} else {
		if err := validateGistID(gistID); err != nil {
			return nil, err
		}
		method = http.MethodPatch
		apiURL = fmt.Sprintf("%s/gists/%s", githubAPIBaseURL, url.PathEscape(gistID))
	}

	req, err := http.NewRequestWithContext(ctx, method, apiURL, strings.NewReader(string(bodyJSON)))
	if err != nil {
		return nil, fmt.Errorf("创建 HTTP 请求失败: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Content-Type", "application/json")

	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 GitHub 失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close response body", zap.Error(err))
		}
	}()

	respBody, readErr := readBounded(resp.Body, maxBackupResponseBytes)
	if readErr != nil {
		return nil, fmt.Errorf("读取 GitHub 响应失败: %w", readErr)
	}

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		switch {
		case resp.StatusCode == http.StatusUnauthorized:
			return nil, fmt.Errorf("%w GitHub API 错误 %d: %s", ErrGitHubTokenInvalid, resp.StatusCode, string(respBody))
		case resp.StatusCode == http.StatusNotFound && gistID != "":
			return nil, fmt.Errorf("%w: %s", ErrGistNotFound, gistID)
		}
		return nil, fmt.Errorf("GitHub API 错误 %d: %s", resp.StatusCode, string(respBody))
	}

	var gist struct {
		ID          string `json:"id"`
		Description string `json:"description"`
		UpdatedAt   string `json:"updated_at"`
		HTMLURL     string `json:"html_url"`
	}
	if err := json.Unmarshal(respBody, &gist); err != nil {
		return nil, fmt.Errorf("解析响应失败: %w", err)
	}

	return &GistInfo{
		ID:          gist.ID,
		Description: gist.Description,
		UpdatedAt:   gist.UpdatedAt,
		HTMLURL:     gist.HTMLURL,
	}, nil
}

// GetGistContent 读取 Gist 中的备份内容
func GetGistContent(token, gistID string) ([]byte, error) {
	return GetGistContentContext(context.Background(), token, gistID)
}

// GetGistContentContext 读取 Gist 中的备份内容（透传 ctx；支持 truncated 时通过 raw_url 拉取完整内容）。
func GetGistContentContext(ctx context.Context, token, gistID string) ([]byte, error) {
	if err := validateGistID(gistID); err != nil {
		return nil, err
	}
	apiURL := fmt.Sprintf("%s/gists/%s", githubAPIBaseURL, url.PathEscape(gistID))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
	if err != nil {
		logger.Ctx(ctx).Warn("create gist content request", zap.Error(err))
		return nil, fmt.Errorf("创建请求失败: %w", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 GitHub 失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close response body", zap.Error(err))
		}
	}()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w GitHub API 错误: %d", ErrGitHubTokenInvalid, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GitHub API 错误: %d", resp.StatusCode)
	}

	body, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取响应失败: %w", err)
	}

	var gist struct {
		Files map[string]struct {
			Content   string `json:"content"`
			Truncated bool   `json:"truncated"`
			RawURL    string `json:"raw_url"`
		} `json:"files"`
	}
	if err := json.Unmarshal(body, &gist); err != nil {
		return nil, fmt.Errorf("解析响应失败: %w", err)
	}

	file, ok := gist.Files[gistBackupFilename]
	if !ok {
		return nil, fmt.Errorf("gist 中未找到备份文件 %s", gistBackupFilename)
	}

	if file.Truncated {
		if strings.TrimSpace(file.RawURL) == "" {
			return nil, fmt.Errorf("gist 备份内容已截断且缺少 raw_url")
		}
		return fetchGistRawURL(ctx, token, file.RawURL)
	}

	return []byte(file.Content), nil
}

func fetchGistRawURL(ctx context.Context, token, rawURL string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, fmt.Errorf("创建 raw_url 请求失败: %w", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("拉取 Gist 完整内容失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close raw_url response body", zap.Error(err))
		}
	}()
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w GitHub raw_url 错误: %d", ErrGitHubTokenInvalid, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("拉取 Gist 完整内容失败: HTTP %d", resp.StatusCode)
	}
	data, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取 Gist 完整内容失败: %w", err)
	}
	return data, nil
}

// ListBackupGists 列出用户的 OpsKat 备份 Gist
func ListBackupGists(token string) ([]*GistInfo, error) {
	return ListBackupGistsContext(context.Background(), token)
}

// ListBackupGistsContext 分页列出用户的 OpsKat 备份 Gist（透传 ctx，401 返回 token 失效标记）。
func ListBackupGistsContext(ctx context.Context, token string) ([]*GistInfo, error) {
	var result []*GistInfo
	nextURL := githubAPIBaseURL + "/gists?per_page=100"

	for page := 1; page <= maxGistListPages && nextURL != ""; page++ {
		pageItems, linkNext, err := listGistsPage(ctx, token, nextURL)
		if err != nil {
			return nil, err
		}
		for _, g := range pageItems {
			if _, ok := g.Files[gistBackupFilename]; ok {
				result = append(result, &GistInfo{
					ID:          g.ID,
					Description: g.Description,
					UpdatedAt:   g.UpdatedAt,
					HTMLURL:     g.HTMLURL,
				})
			}
		}
		if linkNext != "" {
			nextURL = linkNext
		} else if len(pageItems) == 100 {
			nextURL = githubAPIBaseURL + "/gists?per_page=100&page=" + strconv.Itoa(page+1)
		} else {
			break
		}
	}
	return result, nil
}

type githubGistListItem struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	UpdatedAt   string `json:"updated_at"`
	HTMLURL     string `json:"html_url"`
	Files       map[string]struct {
		Filename string `json:"filename"`
	} `json:"files"`
}

func listGistsPage(ctx context.Context, token, pageURL string) ([]githubGistListItem, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pageURL, nil)
	if err != nil {
		logger.Ctx(ctx).Warn("create list gists request", zap.Error(err))
		return nil, "", fmt.Errorf("创建请求失败: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := githubHTTPClient.Do(req)
	if err != nil {
		return nil, "", fmt.Errorf("请求 GitHub 失败: %w", err)
	}
	defer func() {
		if err := resp.Body.Close(); err != nil {
			logger.Ctx(ctx).Warn("close response body", zap.Error(err))
		}
	}()

	if resp.StatusCode == http.StatusUnauthorized {
		return nil, "", fmt.Errorf("%w GitHub API 错误: %d", ErrGitHubTokenInvalid, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("GitHub API 错误: %d", resp.StatusCode)
	}

	body, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return nil, "", fmt.Errorf("读取响应失败: %w", err)
	}

	var gists []githubGistListItem
	if err := json.Unmarshal(body, &gists); err != nil {
		return nil, "", fmt.Errorf("解析响应失败: %w", err)
	}
	return gists, parseGitHubNextLink(resp.Header.Get("Link")), nil
}

// parseGitHubNextLink extracts the URL with rel="next" from an RFC 5988 Link header.
func parseGitHubNextLink(header string) string {
	if header == "" {
		return ""
	}
	for _, part := range strings.Split(header, ",") {
		segments := strings.Split(strings.TrimSpace(part), ";")
		if len(segments) < 2 {
			continue
		}
		rawLink := strings.TrimSpace(segments[0])
		if !strings.HasPrefix(rawLink, "<") || !strings.HasSuffix(rawLink, ">") {
			continue
		}
		for _, param := range segments[1:] {
			if strings.EqualFold(strings.TrimSpace(param), `rel="next"`) {
				return rawLink[1 : len(rawLink)-1]
			}
		}
	}
	return ""
}
