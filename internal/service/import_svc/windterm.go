package import_svc

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime"
	"strings"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

const windTermDefaultUsername = "root"

func init() {
	RegisterImporter(windTermImporter{})
}

type windTermImporter struct{}

func (windTermImporter) Descriptor() ImporterDescriptor {
	return ImporterDescriptor{
		ID:        SourceIDWindTerm,
		AssetType: asset_entity.AssetTypeSSH,
		FileFilters: []FileFilter{
			{DisplayName: "WindTerm user.sessions", Pattern: "*.sessions"},
			{DisplayName: "All Files", Pattern: "*"},
		},
		Extensions:  []string{".sessions"},
		MultiFile:   false,
		CanDetect:   false,
		NeedsSecret: false,
		HasTemplate: false,
		Order:       30,
	}
}

func (windTermImporter) DetectDefaultPaths() []string {
	return nil
}

func (windTermImporter) Template() ([]byte, string, error) {
	return nil, "", fmt.Errorf("WindTerm 导入源不支持模板导出")
}

func (windTermImporter) Parse(files []SourceFile, _ ParseOptions) (*ParsedBatch, error) {
	if len(files) == 0 {
		return nil, fmt.Errorf("未提供 WindTerm 配置文件")
	}
	sessions, err := parseWindTermSessions(files[0].Content)
	if err != nil {
		return nil, err
	}

	groupSet := make(map[string]bool)
	var groups []PreviewGroup
	entries := make([]ParsedEntry, 0, len(sessions))

	for idx, session := range sessions {
		entry := normalizeWindTermSessionForOS(session, runtime.GOOS)
		reason := ""
		if entry.Host == "" {
			reason = "host 为空"
		}
		if entry.GroupID != "" {
			for _, group := range windTermGroupPaths(entry.GroupID) {
				if !groupSet[group.ID] {
					groups = append(groups, group)
					groupSet[group.ID] = true
				}
			}
		}

		segments := windTermGroupSegments(entry.GroupID)
		entries = append(entries, ParsedEntry{
			Index:     idx,
			AssetType: asset_entity.AssetTypeSSH,
			Name:      entry.Name,
			Host:      entry.Host,
			Port:      entry.Port,
			Username:  entry.Username,
			AuthType:  entry.AuthType,
			GroupID:   entry.GroupID,
			GroupName: strings.Join(segments, " > "),
			GroupPath: segments,
			Reason:    reason,
			Warning:   entry.Warning,
			payload: &sshImportPayload{
				Host:        entry.Host,
				Port:        entry.Port,
				Username:    entry.Username,
				AuthType:    entry.AuthType,
				PrivateKeys: entry.PrivateKeys,
			},
		})
	}

	return &ParsedBatch{
		Groups:  groups,
		Entries: entries,
		target:  defaultSSHTarget,
	}, nil
}

// WindTermPreviewResult 保留旧预览返回结构供 Stage 1 兼容编译。
type WindTermPreviewResult struct {
	Preview  *PreviewResult `json:"preview"`
	SourceID string         `json:"sourceId"`
}

type windTermSession struct {
	Group               string `json:"session.group"`
	Label               string `json:"session.label"`
	Port                int    `json:"session.port"`
	Protocol            string `json:"session.protocol"`
	Target              string `json:"session.target"`
	UUID                string `json:"session.uuid"`
	User                string `json:"session.user"`
	Username            string `json:"session.username"`
	SSHUser             string `json:"ssh.user"`
	IdentityFile        string `json:"ssh.identityFilePath"`
	IdentityFileWindows string `json:"ssh.identityFilePath.windows"`
	IdentityFileMacOS   string `json:"ssh.identityFilePath.macos"`
	IdentityFileLinux   string `json:"ssh.identityFilePath.linux"`
}

// PreviewWindTermConfig 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func PreviewWindTermConfig(ctx context.Context, data []byte) (*PreviewResult, error) {
	return previewImporter(ctx, windTermImporter{}, []SourceFile{{Name: "user.sessions", Content: data}})
}

// ImportWindTermSelected 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func ImportWindTermSelected(ctx context.Context, data []byte, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	return executeImporter(ctx, windTermImporter{}, []SourceFile{{Name: "user.sessions", Content: data}}, selectedIndexes, opts)
}

type normalizedWindTermSession struct {
	Name        string
	Host        string
	Port        int
	Username    string
	AuthType    string
	GroupID     string
	PrivateKeys []string
	Warning     string
}

func parseWindTermSessions(data []byte) ([]windTermSession, error) {
	var rawSessions []windTermSession
	if err := json.Unmarshal(data, &rawSessions); err != nil {
		return nil, fmt.Errorf("解析 WindTerm 配置失败: %w", err)
	}

	sessions := make([]windTermSession, 0, len(rawSessions))
	for _, session := range rawSessions {
		if strings.EqualFold(session.Protocol, "SSH") {
			sessions = append(sessions, session)
		}
	}
	return sessions, nil
}

func normalizeWindTermSession(session windTermSession) normalizedWindTermSession {
	return normalizeWindTermSessionForOS(session, runtime.GOOS)
}

func normalizeWindTermSessionForOS(session windTermSession, goos string) normalizedWindTermSession {
	host, username, defaultedUser := parseWindTermTargetAndUser(session)
	port := session.Port
	if port <= 0 {
		port = 22
	}
	name := strings.TrimSpace(session.Label)
	if name == "" {
		name = fmt.Sprintf("%s@%s:%d", username, host, port)
	}

	warning := ""
	if defaultedUser {
		warning = appendWarning(warning, "WindTerm 未包含明文用户名，默认使用 root，导入后可按需修改")
	}

	var privateKeys []string
	keyPath, keyWarn := selectWindTermKeyPath(session, goos)
	if keyPath != "" {
		privateKeys = append(privateKeys, keyPath)
	}
	if keyWarn != "" {
		warning = appendWarning(warning, keyWarn)
	}

	authType := asset_entity.AuthTypePassword
	if len(privateKeys) > 0 {
		authType = asset_entity.AuthTypeKey
	}

	return normalizedWindTermSession{
		Name:     name,
		Host:     host,
		Port:     port,
		Username: username,
		AuthType: authType,
		// 归一化分组路径，保证 item.GroupID 与 windTermGroupPaths/ensureGroupPath 生成的层级 ID 一致
		GroupID:     strings.Join(windTermGroupSegments(session.Group), ">"),
		PrivateKeys: privateKeys,
		Warning:     warning,
	}
}

func parseWindTermTargetAndUser(session windTermSession) (host, username string, defaulted bool) {
	rawTarget := strings.TrimSpace(session.Target)
	for _, candidate := range []string{session.User, session.Username, session.SSHUser} {
		if u := strings.TrimSpace(candidate); u != "" {
			username = u
			break
		}
	}

	if at := strings.LastIndex(rawTarget, "@"); at > 0 && at < len(rawTarget)-1 {
		targetUser := strings.TrimSpace(rawTarget[:at])
		targetHost := strings.TrimSpace(rawTarget[at+1:])
		if targetHost != "" {
			host = targetHost
			if username == "" && targetUser != "" {
				username = targetUser
			}
		} else {
			host = rawTarget
		}
	} else {
		host = rawTarget
	}

	if username == "" {
		return host, windTermDefaultUsername, true
	}
	return host, username, false
}

// selectWindTermKeyPath 按当前 OS 优先级选择可用的 SSH 密钥路径：
// 优先当前 OS 专属字段，其次通用 ssh.identityFilePath，再次跨平台可用路径（如 ~/.ssh/...）。
func selectWindTermKeyPath(session windTermSession, goos string) (string, string) {
	var ordered []string
	switch goos {
	case "windows":
		ordered = []string{
			session.IdentityFileWindows,
			session.IdentityFile,
			session.IdentityFileMacOS,
			session.IdentityFileLinux,
		}
	case "darwin":
		ordered = []string{
			session.IdentityFileMacOS,
			session.IdentityFile,
			session.IdentityFileLinux,
			session.IdentityFileWindows,
		}
	default:
		ordered = []string{
			session.IdentityFileLinux,
			session.IdentityFile,
			session.IdentityFileMacOS,
			session.IdentityFileWindows,
		}
	}

	hasAnyPath := false
	for _, candidate := range ordered {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" {
			continue
		}
		hasAnyPath = true
		if windTermKeyPathUsableForOS(candidate, goos) {
			return expandPath(candidate), ""
		}
	}
	if hasAnyPath {
		return "", "已跳过不适用于当前系统的密钥路径，回退为密码认证"
	}
	return "", ""
}

func windTermKeyPathUsableForOS(path, goos string) bool {
	if goos == "windows" {
		// Windows 上 ~ 路径、盘符路径、UNC 路径与相对路径均可用；纯 POSIX 绝对路径（如 /home/...）不可用
		if strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "//") {
			return false
		}
		return true
	}
	return !isWindowsAbsPath(path)
}

// isWindowsAbsPath 识别盘符路径（C:\ 或 C:/）与 UNC 路径（\\server\share）
func isWindowsAbsPath(path string) bool {
	if strings.HasPrefix(path, `\\`) {
		return true
	}
	if len(path) >= 3 && path[1] == ':' && (path[2] == '\\' || path[2] == '/') {
		c := path[0]
		return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
	}
	return false
}

// windTermGroupSegments 把 ">" 分隔的分组路径切成去空白、非空的层级名
func windTermGroupSegments(path string) []string {
	var segments []string
	for _, part := range strings.Split(path, ">") {
		name := strings.TrimSpace(part)
		if name == "" {
			continue
		}
		segments = append(segments, name)
	}
	return segments
}

func windTermGroupPaths(path string) []PreviewGroup {
	segments := windTermGroupSegments(path)
	groups := make([]PreviewGroup, 0, len(segments))
	current := make([]string, 0, len(segments))
	for _, name := range segments {
		current = append(current, name)
		id := strings.Join(current, ">")
		groups = append(groups, PreviewGroup{ID: id, Name: name})
	}
	return groups
}
