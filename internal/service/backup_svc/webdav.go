package backup_svc

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/opskat/opskat/internal/pkg/netproxy"
)

const (
	webDAVBackupFilename   = gistBackupFilename
	webDAVDefaultDirectory = "opskat"
	maxWebDAVMkcolDepth    = 16
)

// WebDAVAuthType 描述 WebDAV 服务器接受的鉴权方式。
type WebDAVAuthType string

const (
	WebDAVAuthNone   WebDAVAuthType = "none"
	WebDAVAuthBasic  WebDAVAuthType = "basic"
	WebDAVAuthBearer WebDAVAuthType = "bearer"
)

// webDAVHTTPClient 不跟随重定向：3xx 会把 PUT/PROPFIND/MKCOL/DELETE 改写成 GET，导致难以排查的失败；
// 由 webDAVRequestContext 显式处理 3xx 并要求用户修正 URL。
var webDAVHTTPClient = &http.Client{
	Timeout:   30 * time.Second,
	Transport: netproxy.Transport(),
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// ValidateWebDAVURL 校验给定的 WebDAV URL 是否符合保存条件：scheme 为 http/https、有 host、不内嵌账号密码。
// 在 App 层保存配置之前调用，确保不会把含明文凭据的 URL 写到 config.json。
func ValidateWebDAVURL(raw string) error {
	_, err := parseWebDAVBaseURL(raw)
	return err
}

// ValidateWebDAVConfig 校验 URL 与 AuthType 必填字段。
// app 层在 Save / Test 入口处调用，避免发出无意义请求。
func ValidateWebDAVConfig(cfg WebDAVConfig) error {
	if err := ValidateWebDAVURL(cfg.URL); err != nil {
		return err
	}
	switch cfg.AuthType {
	case WebDAVAuthNone, "":
		return nil
	case WebDAVAuthBasic:
		if strings.TrimSpace(cfg.Username) == "" {
			return fmt.Errorf("WebDAV username is required for basic auth")
		}
		if cfg.Password == "" {
			return fmt.Errorf("WebDAV password is required for basic auth")
		}
		return nil
	case WebDAVAuthBearer:
		if strings.TrimSpace(cfg.Token) == "" {
			return fmt.Errorf("WebDAV token is required for bearer auth")
		}
		return nil
	default:
		return fmt.Errorf("unsupported WebDAV auth type %q", cfg.AuthType)
	}
}

// WebDAVConfig contains the connection details used for WebDAV backup transport.
type WebDAVConfig struct {
	URL      string         `json:"url"`
	AuthType WebDAVAuthType `json:"authType"`
	Username string         `json:"username,omitempty"` // 仅 basic
	Password string         `json:"password,omitempty"` // 仅 basic
	Token    string         `json:"token,omitempty"`    // 仅 bearer
}

// WebDAVBackupInfo is the frontend-facing metadata for a remote backup file.
type WebDAVBackupInfo struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	UpdatedAt string `json:"updatedAt"`
	Size      int64  `json:"size"`
	// Auto 表示自动备份文件；CreatedAt 是从文件名解析出的写入时间（RFC3339 UTC）。
	Auto      bool   `json:"auto"`
	CreatedAt string `json:"createdAt,omitempty"`
}

// CreateOrUpdateWebDAVBackup uploads the canonical encrypted backup file to WebDAV.
func CreateOrUpdateWebDAVBackup(cfg WebDAVConfig, content []byte) (*WebDAVBackupInfo, error) {
	return CreateOrUpdateWebDAVBackupContext(context.Background(), cfg, content)
}

// CreateOrUpdateWebDAVBackupContext uploads the canonical encrypted backup file to WebDAV with ctx.
func CreateOrUpdateWebDAVBackupContext(ctx context.Context, cfg WebDAVConfig, content []byte) (*WebDAVBackupInfo, error) {
	dirURL, err := webDAVDirectoryURL(cfg.URL)
	if err != nil {
		return nil, err
	}
	if err := ensureWebDAVDirectoryContext(ctx, cfg, dirURL); err != nil {
		return nil, err
	}

	fileURL, err := webDAVFileURL(cfg.URL, webDAVBackupFilename)
	if err != nil {
		return nil, err
	}
	status, body, err := webDAVRequestContext(ctx, cfg, http.MethodPut, fileURL, content, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK && status != http.StatusCreated && status != http.StatusNoContent {
		return nil, fmt.Errorf("WebDAV upload failed: HTTP %d: %s", status, string(body))
	}
	return &WebDAVBackupInfo{
		Name:      webDAVBackupFilename,
		Path:      fileURL,
		UpdatedAt: time.Now().Format(time.RFC3339),
		Size:      int64(len(content)),
	}, nil
}

// UploadWebDAVAutoBackup 把一份自动备份写成 at 时刻命名的新文件：先 PUT 到临时文件，成功后
// MOVE 成正式文件名；PUT 或 MOVE 失败时删掉临时文件，目录里已有的版本不受影响。
func UploadWebDAVAutoBackup(cfg WebDAVConfig, content []byte, at time.Time) (*WebDAVBackupInfo, error) {
	return UploadWebDAVAutoBackupContext(context.Background(), cfg, content, at)
}

// UploadWebDAVAutoBackupContext uploads a timestamped auto-backup with ctx.
func UploadWebDAVAutoBackupContext(ctx context.Context, cfg WebDAVConfig, content []byte, at time.Time) (*WebDAVBackupInfo, error) {
	dirURL, err := webDAVDirectoryURL(cfg.URL)
	if err != nil {
		return nil, err
	}
	if err := ensureWebDAVDirectoryContext(ctx, cfg, dirURL); err != nil {
		return nil, err
	}
	name := AutoBackupName(at)
	fileURL, err := webDAVFileURL(cfg.URL, name)
	if err != nil {
		return nil, err
	}
	tempURL, err := webDAVFileURL(cfg.URL, AutoBackupTempName(name))
	if err != nil {
		return nil, err
	}

	removeTemp := func(err error) error {
		delStatus, _, delErr := webDAVRequestContext(ctx, cfg, http.MethodDelete, tempURL, nil, nil)
		if delErr != nil {
			return fmt.Errorf("%w (cleanup temp file: %v)", err, delErr)
		}
		if delStatus >= 300 && delStatus != http.StatusNotFound {
			return fmt.Errorf("%w (cleanup temp file: HTTP %d)", err, delStatus)
		}
		return err
	}

	status, body, err := webDAVRequestContext(ctx, cfg, http.MethodPut, tempURL, content, nil)
	if err == nil && status != http.StatusOK && status != http.StatusCreated && status != http.StatusNoContent {
		err = fmt.Errorf("WebDAV upload failed: HTTP %d: %s", status, string(body))
	}
	if err != nil {
		return nil, removeTemp(err)
	}

	status, body, err = webDAVRequestContext(ctx, cfg, "MOVE", tempURL, nil, map[string]string{
		"Destination": fileURL,
		"Overwrite":   "T",
	})
	if err == nil && status != http.StatusCreated && status != http.StatusNoContent && status != http.StatusOK {
		err = fmt.Errorf("WebDAV rename failed: HTTP %d: %s", status, string(body))
	}
	if err != nil {
		return nil, removeTemp(err)
	}
	return &WebDAVBackupInfo{
		Name:      name,
		Path:      fileURL,
		UpdatedAt: time.Now().Format(time.RFC3339),
		Size:      int64(len(content)),
		Auto:      true,
		CreatedAt: at.UTC().Format(time.RFC3339Nano),
	}, nil
}

// PruneWebDAVAutoBackups 只在自动备份命名范围内保留最新 keep 份，删除更早的。
func PruneWebDAVAutoBackups(cfg WebDAVConfig, keep int) error {
	return PruneWebDAVAutoBackupsContext(context.Background(), cfg, keep)
}

// PruneWebDAVAutoBackupsContext prunes older auto-backups on WebDAV with ctx.
func PruneWebDAVAutoBackupsContext(ctx context.Context, cfg WebDAVConfig, keep int) error {
	list, err := ListWebDAVBackupsContext(ctx, cfg)
	if err != nil {
		return err
	}
	names := make([]string, 0, len(list))
	for _, b := range list {
		names = append(names, b.Name)
	}
	for _, name := range AutoBackupsToPrune(names, keep) {
		fileURL, err := webDAVFileURL(cfg.URL, name)
		if err != nil {
			return err
		}
		status, body, err := webDAVRequestContext(ctx, cfg, http.MethodDelete, fileURL, nil, nil)
		if err != nil {
			return err
		}
		if status >= 300 && status != http.StatusNotFound {
			return fmt.Errorf("WebDAV delete %s failed: HTTP %d: %s", name, status, string(body))
		}
	}
	return nil
}

// ListWebDAVBackups lists OpsKat backup files from the configured WebDAV directory.
func ListWebDAVBackups(cfg WebDAVConfig) ([]*WebDAVBackupInfo, error) {
	return ListWebDAVBackupsContext(context.Background(), cfg)
}

// ListWebDAVBackupsContext lists OpsKat backup files from WebDAV with ctx.
func ListWebDAVBackupsContext(ctx context.Context, cfg WebDAVConfig) ([]*WebDAVBackupInfo, error) {
	dirURL, err := webDAVDirectoryURL(cfg.URL)
	if err != nil {
		return nil, err
	}
	body := []byte(`<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><getlastmodified/><getcontentlength/><resourcetype/></prop></propfind>`)
	status, respBody, err := webDAVRequestContext(ctx, cfg, "PROPFIND", dirURL, body, map[string]string{
		"Depth":        "1",
		"Content-Type": "application/xml; charset=utf-8",
	})
	if err != nil {
		return nil, err
	}
	if status != 207 && status != http.StatusOK {
		if status == http.StatusNotFound {
			return []*WebDAVBackupInfo{}, nil
		}
		return nil, fmt.Errorf("WebDAV list failed: HTTP %d: %s", status, string(respBody))
	}
	return parseWebDAVBackupList(respBody)
}

// GetWebDAVBackupContent downloads a selected OpsKat backup file from WebDAV.
func GetWebDAVBackupContent(cfg WebDAVConfig, name string) ([]byte, error) {
	return GetWebDAVBackupContentContext(context.Background(), cfg, name)
}

// GetWebDAVBackupContentContext downloads a selected OpsKat backup file from WebDAV with ctx.
func GetWebDAVBackupContentContext(ctx context.Context, cfg WebDAVConfig, name string) ([]byte, error) {
	fileURL, err := webDAVFileURL(cfg.URL, name)
	if err != nil {
		return nil, err
	}
	status, body, err := webDAVRequestContext(ctx, cfg, http.MethodGet, fileURL, nil, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("WebDAV download failed: HTTP %d: %s", status, string(body))
	}
	return body, nil
}

// TestWebDAVConnection verifies that the configured WebDAV directory is reachable, writable,
// and supports MOVE (matching UploadWebDAVAutoBackup's atomic PUT -> MOVE workflow).
func TestWebDAVConnection(cfg WebDAVConfig) error {
	return TestWebDAVConnectionContext(context.Background(), cfg)
}

// TestWebDAVConnectionContext verifies WebDAV connectivity, PUT, MOVE, and DELETE with ctx.
func TestWebDAVConnectionContext(ctx context.Context, cfg WebDAVConfig) error {
	dirURL, err := webDAVDirectoryURL(cfg.URL)
	if err != nil {
		return err
	}
	if err := ensureWebDAVDirectoryContext(ctx, cfg, dirURL); err != nil {
		return err
	}

	stamp := strconv.FormatInt(time.Now().UnixNano(), 10)
	probeTempName := ".opskat-webdav-connection-test-" + stamp + ".tmp"
	probeDestName := ".opskat-webdav-connection-test-" + stamp
	probeTempURL, err := webDAVFileURL(cfg.URL, probeTempName)
	if err != nil {
		return err
	}
	probeDestURL, err := webDAVFileURL(cfg.URL, probeDestName)
	if err != nil {
		return err
	}

	status, body, err := webDAVRequestContext(ctx, cfg, http.MethodPut, probeTempURL, []byte("ok"), nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK && status != http.StatusCreated && status != http.StatusNoContent {
		return fmt.Errorf("WebDAV connection test upload failed: HTTP %d: %s", status, string(body))
	}

	status, body, err = webDAVRequestContext(ctx, cfg, "MOVE", probeTempURL, nil, map[string]string{
		"Destination": probeDestURL,
		"Overwrite":   "T",
	})
	if err != nil {
		_, _, _ = webDAVRequestContext(ctx, cfg, http.MethodDelete, probeTempURL, nil, nil)
		return fmt.Errorf("WebDAV connection test MOVE failed: %w", err)
	}
	if status != http.StatusOK && status != http.StatusCreated && status != http.StatusNoContent {
		_, _, _ = webDAVRequestContext(ctx, cfg, http.MethodDelete, probeTempURL, nil, nil)
		return fmt.Errorf("WebDAV connection test MOVE failed: HTTP %d: %s", status, string(body))
	}

	status, body, err = webDAVRequestContext(ctx, cfg, http.MethodDelete, probeDestURL, nil, nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK &&
		status != http.StatusAccepted &&
		status != http.StatusNoContent &&
		status != http.StatusNotFound {
		return fmt.Errorf("WebDAV connection test cleanup failed: HTTP %d: %s", status, string(body))
	}

	return nil
}

func ensureWebDAVDirectory(cfg WebDAVConfig, dirURL string) error {
	return ensureWebDAVDirectoryContext(context.Background(), cfg, dirURL)
}

func ensureWebDAVDirectoryContext(ctx context.Context, cfg WebDAVConfig, dirURL string) error {
	return ensureWebDAVDirectoryDepth(ctx, cfg, dirURL, 0)
}

func ensureWebDAVDirectoryDepth(ctx context.Context, cfg WebDAVConfig, dirURL string, depth int) error {
	status, body, err := webDAVRequestContext(ctx, cfg, "MKCOL", dirURL, nil, nil)
	if err != nil {
		return err
	}
	// 405 = MKCOL on existing collection (RFC 4918 §9.3.1).
	if status == http.StatusOK ||
		status == http.StatusCreated ||
		status == http.StatusNoContent ||
		status == http.StatusMethodNotAllowed {
		return nil
	}
	// 409 Conflict can mean either missing parent collection (RFC 4918 §9.3.1) or an existing
	// resource (Nextcloud/ownCloud quirk). Verify via PROPFIND instead of swallowing 409 blindly.
	if status == http.StatusConflict {
		exists, isCollection, probeErr := probeWebDAVCollection(ctx, cfg, dirURL)
		if probeErr != nil {
			return fmt.Errorf("WebDAV create directory failed (HTTP 409, probe failed: %v): %s", probeErr, string(body))
		}
		if exists {
			if isCollection {
				return nil
			}
			return fmt.Errorf("WebDAV target path exists but is not a directory")
		}
		// Parent collection is missing; create parent progressively and retry MKCOL.
		parentURL := webDAVParentURL(dirURL)
		if parentURL != "" && depth < maxWebDAVMkcolDepth {
			if parentErr := ensureWebDAVDirectoryDepth(ctx, cfg, parentURL, depth+1); parentErr != nil {
				return parentErr
			}
			retryStatus, retryBody, retryErr := webDAVRequestContext(ctx, cfg, "MKCOL", dirURL, nil, nil)
			if retryErr != nil {
				return retryErr
			}
			if retryStatus == http.StatusOK ||
				retryStatus == http.StatusCreated ||
				retryStatus == http.StatusNoContent ||
				retryStatus == http.StatusMethodNotAllowed {
				return nil
			}
			return fmt.Errorf("WebDAV create directory failed: HTTP %d: %s", retryStatus, string(retryBody))
		}
	}
	return fmt.Errorf("WebDAV create directory failed: HTTP %d: %s", status, string(body))
}

func probeWebDAVCollection(ctx context.Context, cfg WebDAVConfig, dirURL string) (exists bool, isCollection bool, err error) {
	body := []byte(`<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>`)
	status, respBody, reqErr := webDAVRequestContext(ctx, cfg, "PROPFIND", dirURL, body, map[string]string{
		"Depth":        "0",
		"Content-Type": "application/xml; charset=utf-8",
	})
	if reqErr != nil {
		return false, false, reqErr
	}
	if status == http.StatusNotFound {
		return false, false, nil
	}
	if status != 207 && status != http.StatusOK {
		return false, false, fmt.Errorf("PROPFIND HTTP %d", status)
	}
	var ms webDAVMultiStatus
	if err := xml.Unmarshal(respBody, &ms); err != nil {
		return false, false, fmt.Errorf("parse PROPFIND response: %w", err)
	}
	if len(ms.Responses) == 0 {
		return false, false, fmt.Errorf("empty PROPFIND response")
	}
	prop := ms.Responses[0].bestProp()
	return true, prop.ResourceType.Collection != nil, nil
}

func webDAVParentURL(dirURL string) string {
	u, err := url.Parse(dirURL)
	if err != nil {
		return ""
	}
	trimmed := strings.TrimRight(u.Path, "/")
	if trimmed == "" || trimmed == "/" {
		return ""
	}
	parentPath := path.Dir(trimmed)
	if parentPath == "." || parentPath == "/" || parentPath == trimmed {
		return ""
	}
	u.Path = parentPath + "/"
	u.RawPath = ""
	return u.String()
}

func webDAVRequest(cfg WebDAVConfig, method, target string, body []byte, headers map[string]string) (int, []byte, error) {
	return webDAVRequestContext(context.Background(), cfg, method, target, body, headers)
}

// webDAVRequestContext 只暴露状态码 + 响应体，避免把已 Close 的 *http.Response 抛回给调用方造成误用。
func webDAVRequestContext(ctx context.Context, cfg WebDAVConfig, method, target string, body []byte, headers map[string]string) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return 0, nil, fmt.Errorf("create WebDAV request: %w", err)
	}
	applyWebDAVAuth(req, cfg)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := webDAVHTTPClient.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("request WebDAV: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, err := readBounded(resp.Body, maxBackupResponseBytes)
	if err != nil {
		return 0, nil, fmt.Errorf("read WebDAV response: %w", err)
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		location := strings.TrimSpace(resp.Header.Get("Location"))
		if location == "" {
			return resp.StatusCode, respBody, fmt.Errorf("WebDAV server returned redirect HTTP %d; please configure the final WebDAV URL directly", resp.StatusCode)
		}
		return resp.StatusCode, respBody, fmt.Errorf("WebDAV server redirected to %q (HTTP %d); please configure the final WebDAV URL directly", location, resp.StatusCode)
	}
	return resp.StatusCode, respBody, nil
}

// applyWebDAVAuth 按 cfg.AuthType 给 req 注入鉴权头。
// 抽成函数：单测可直接验证 header；新增 Digest 等鉴权方式时仅改这一处。
func applyWebDAVAuth(req *http.Request, cfg WebDAVConfig) {
	switch cfg.AuthType {
	case WebDAVAuthBasic:
		req.SetBasicAuth(cfg.Username, cfg.Password)
	case WebDAVAuthBearer:
		if cfg.Token != "" {
			req.Header.Set("Authorization", "Bearer "+cfg.Token)
		}
	case WebDAVAuthNone, "":
		// no-op
	}
}

func webDAVDirectoryURL(raw string) (string, error) {
	u, err := parseWebDAVBaseURL(raw)
	if err != nil {
		return "", err
	}
	u.Path = webDAVStoragePath(u.Path)
	u.RawPath = ""
	return u.String(), nil
}

func webDAVFileURL(raw, name string) (string, error) {
	if name == "" {
		name = webDAVBackupFilename
	}
	// 额外拒绝 "."、".." 以及 path.Base 之后才能识别的 "\\" 路径分隔符，
	// 防止任何形式的路径穿越被拼到目录 URL 后面。
	if name == "." || name == ".." || strings.ContainsAny(name, `/\`) || name != path.Base(name) {
		return "", fmt.Errorf("invalid WebDAV backup name %q", name)
	}
	u, err := parseWebDAVBaseURL(raw)
	if err != nil {
		return "", err
	}
	// url.URL.Path 存未转义路径，由 u.String() 统一编码一次，避免把 url.PathEscape 写入 u.Path 导致二次转义。
	u.Path = strings.TrimRight(webDAVStoragePath(u.Path), "/") + "/" + name
	u.RawPath = ""
	return u.String(), nil
}

func webDAVStoragePath(rawPath string) string {
	cleanPath := strings.TrimRight(rawPath, "/")
	if path.Base(cleanPath) == webDAVDefaultDirectory {
		return cleanPath + "/"
	}
	if cleanPath == "" {
		return "/" + webDAVDefaultDirectory + "/"
	}
	return cleanPath + "/" + webDAVDefaultDirectory + "/"
}

func parseWebDAVBaseURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("WebDAV URL is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("parse WebDAV URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("WebDAV URL must start with http:// or https://")
	}
	if u.Host == "" {
		return nil, fmt.Errorf("WebDAV URL must include a host")
	}
	// 拒绝形如 https://user:pass@host/path 的 URL：
	// 这里保存进 config 的是 URL 本身（明文），同时账号密码已经有专门的 Username/Password 字段，
	// 否则用户的密码会以明文写入 config.json，并且会被 BasicAuth 重复发送。
	if u.User != nil {
		return nil, fmt.Errorf("WebDAV URL must not include credentials; use the username and password fields instead")
	}
	u.RawQuery = ""
	u.Fragment = ""
	return u, nil
}

type webDAVMultiStatus struct {
	Responses []webDAVResponse `xml:"response"`
}

type webDAVResponse struct {
	Href     string             `xml:"href"`
	Propstat []webDAVPropStatus `xml:"propstat"`
}

type webDAVPropStatus struct {
	Status string     `xml:"status"`
	Prop   webDAVProp `xml:"prop"`
}

type webDAVProp struct {
	GetContentLength string             `xml:"getcontentlength"`
	GetLastModified  string             `xml:"getlastmodified"`
	ResourceType     webDAVResourceType `xml:"resourcetype"`
}

type webDAVResourceType struct {
	Collection *struct{} `xml:"collection"`
}

func parseWebDAVBackupList(data []byte) ([]*WebDAVBackupInfo, error) {
	var ms webDAVMultiStatus
	if err := xml.Unmarshal(data, &ms); err != nil {
		return nil, fmt.Errorf("parse WebDAV list: %w", err)
	}
	type item struct {
		info *WebDAVBackupInfo
		at   time.Time
	}
	items := make([]item, 0)
	for _, response := range ms.Responses {
		if response.Href == "" {
			continue
		}
		prop := response.bestProp()
		if prop.ResourceType.Collection != nil {
			continue
		}
		name := webDAVNameFromHref(response.Href)
		if !isOpsKatBackupName(name) {
			continue
		}
		size, _ := strconv.ParseInt(strings.TrimSpace(prop.GetContentLength), 10, 64)
		info := &WebDAVBackupInfo{
			Name:      name,
			Path:      response.Href,
			UpdatedAt: strings.TrimSpace(prop.GetLastModified),
			Size:      size,
		}
		var parsedAt time.Time
		if at, ok := ParseAutoBackupName(name); ok {
			info.Auto = true
			info.CreatedAt = at.UTC().Format(time.RFC3339Nano)
			parsedAt = at
		}
		items = append(items, item{info: info, at: parsedAt})
	}
	// 手动备份在前（保持服务器返回的顺序），自动备份按真实时间戳倒序在后。
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].info.Auto != items[j].info.Auto {
			return !items[i].info.Auto
		}
		if items[i].info.Auto {
			return items[i].at.After(items[j].at)
		}
		return false
	})
	result := make([]*WebDAVBackupInfo, len(items))
	for i, it := range items {
		result[i] = it.info
	}
	return result, nil
}

func (r webDAVResponse) bestProp() webDAVProp {
	for _, ps := range r.Propstat {
		if ps.Status == "" || strings.Contains(ps.Status, " 200 ") {
			return ps.Prop
		}
	}
	if len(r.Propstat) > 0 {
		return r.Propstat[0].Prop
	}
	return webDAVProp{}
}

func webDAVNameFromHref(href string) string {
	// 关键点：url.Parse 后用 EscapedPath() 而不是 .Path——后者会把 %2F 还原成字面上的 '/'，
	// 让下面的 path.Base 错误地把其当成路径分隔符，从而绕过对路径穿越名字的过滤。
	raw := href
	if u, err := url.Parse(href); err == nil {
		raw = u.EscapedPath()
	}
	rawName := path.Base(strings.TrimRight(raw, "/"))
	name, err := url.PathUnescape(rawName)
	if err != nil {
		return ""
	}
	if strings.ContainsAny(name, `/\`) {
		return ""
	}
	return name
}

// isOpsKatBackupName 仅匹配 OpsKat 上传到 WebDAV 的加密备份文件。
// ExportToFile 也会产生 opskat-backup-YYYYMMDD.json（明文）但只会出现在本地，
// 这里限定 .encrypted.json，避免用户把明文备份手动放进同一个目录后被当成可解密的备份导入。
func isOpsKatBackupName(name string) bool {
	if name == "" {
		return false
	}
	return name == webDAVBackupFilename ||
		(strings.HasPrefix(name, "opskat-backup-") && strings.HasSuffix(name, ".encrypted.json"))
}
