package import_svc

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

func init() {
	RegisterImporter(sshConfigImporter{})
}

type sshConfigImporter struct{}

func (sshConfigImporter) Descriptor() ImporterDescriptor {
	return ImporterDescriptor{
		ID:        SourceIDSSHConfig,
		AssetType: asset_entity.AssetTypeSSH,
		FileFilters: []FileFilter{
			{DisplayName: "All Files", Pattern: "*"},
		},
		Extensions:  []string{},
		MultiFile:   false,
		CanDetect:   true,
		NeedsSecret: false,
		HasTemplate: false,
		Order:       10,
	}
}

func (sshConfigImporter) MatchPath(p string) bool {
	normalized := strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	base := strings.ToLower(path.Base(normalized))
	return base == "config" || base == "ssh_config"
}

func (sshConfigImporter) DetectDefaultPaths() []string {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return detectSSHConfigPaths(homeDir, os.Stat)
}

func detectSSHConfigPaths(homeDir string, statFn func(string) (os.FileInfo, error)) []string {
	if homeDir == "" {
		return nil
	}
	path := filepath.Join(homeDir, ".ssh", "config")
	if _, err := statFn(path); err == nil {
		return []string{path}
	}
	return nil
}

func (sshConfigImporter) Template() ([]byte, string, error) {
	return nil, "", fmt.Errorf("不支持导出 SSH Config 模板")
}

func (sshConfigImporter) Parse(files []SourceFile, _ ParseOptions) (*ParsedBatch, error) {
	if len(files) == 0 {
		return nil, fmt.Errorf("未提供 SSH Config 文件")
	}
	hosts := parseSSHConfig(string(files[0].Content))
	// 拖拽识别只能按文件名匹配 config（~/.kube/config、.git/config 也叫这个名字），
	// 解析不出任何主机时明确报错，而不是给出一个空预览让用户误以为导入源识别正确。
	if len(hosts) == 0 {
		return nil, fmt.Errorf("未在文件中找到可导入的 SSH 主机（需要包含 HostName 的 Host 配置块），请确认这是 OpenSSH 客户端配置文件")
	}

	entries := make([]ParsedEntry, 0, len(hosts))
	for idx, h := range hosts {
		port := h.port
		if port == 0 {
			port = 22
		}
		user := h.user
		warning := ""
		if user == "" {
			user = "root"
			warning = appendWarning(warning, "未指定 User，默认使用 root")
		}
		if h.multiHopJump {
			warning = appendWarning(warning, "ProxyJump 包含多跳配置，仅导入第一跳")
		}
		name := h.alias
		if name == "" {
			name = fmt.Sprintf("%s@%s:%d", user, h.hostName, port)
		}

		authType := asset_entity.AuthTypePassword
		var privateKeys []string
		if len(h.identityFiles) > 0 {
			authType = asset_entity.AuthTypeKey
			privateKeys = make([]string, 0, len(h.identityFiles))
			for _, f := range h.identityFiles {
				privateKeys = append(privateKeys, expandPath(f))
			}
		}

		entries = append(entries, ParsedEntry{
			Index:       idx,
			AssetType:   asset_entity.AssetTypeSSH,
			Name:        name,
			Host:        h.hostName,
			Port:        port,
			Username:    user,
			AuthType:    authType,
			Warning:     warning,
			RefName:     h.alias,
			JumpHostRef: h.proxyJump,
			payload: &sshImportPayload{
				Host:        h.hostName,
				Port:        port,
				Username:    user,
				AuthType:    authType,
				PrivateKeys: privateKeys,
			},
		})
	}

	return &ParsedBatch{
		Entries: entries,
		target:  defaultSSHTarget,
	}, nil
}

// sshConfigHost 解析后的 SSH Config Host 块
type sshConfigHost struct {
	alias         string
	hostName      string
	port          int
	user          string
	identityFiles []string
	proxyJump     string
	multiHopJump  bool
}

// PreviewSSHConfig 解析 SSH Config 文件，返回预览（不写数据库）。
// 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func PreviewSSHConfig(ctx context.Context, data []byte) (*PreviewResult, error) {
	return previewImporter(ctx, sshConfigImporter{}, []SourceFile{{Name: "config", Content: data}})
}

// ImportSSHConfigSelected 导入用户选中的 SSH Config 连接。
// 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func ImportSSHConfigSelected(ctx context.Context, data []byte, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	return executeImporter(ctx, sshConfigImporter{}, []SourceFile{{Name: "config", Content: data}}, selectedIndexes, opts)
}

// parseSSHConfig 解析 SSH Config 文件内容
func parseSSHConfig(content string) []sshConfigHost {
	var hosts []sshConfigHost
	var current *sshConfigHost

	scanner := bufio.NewScanner(strings.NewReader(content))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		// 跳过空行和注释
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		// 解析 key value（支持 = 和空格分隔）
		key, value := splitDirective(line)
		if key == "" {
			continue
		}

		switch strings.ToLower(key) {
		case "host":
			// 跳过通配符 pattern（如 * 或 *.example.com）
			if strings.Contains(value, "*") || strings.Contains(value, "?") {
				current = nil
				continue
			}
			// 多个 host alias 只取第一个
			alias := strings.Fields(value)[0]
			hosts = append(hosts, sshConfigHost{alias: alias})
			current = &hosts[len(hosts)-1]

		case "hostname":
			if current != nil {
				current.hostName = value
			}
		case "port":
			if current != nil {
				if p, err := strconv.Atoi(value); err == nil {
					current.port = p
				}
			}
		case "user":
			if current != nil {
				current.user = value
			}
		case "identityfile":
			if current != nil {
				current.identityFiles = append(current.identityFiles, value)
			}
		case "proxyjump":
			if current != nil {
				// ProxyJump 可能是 user@host:port 格式，也可能是别名；取第一跳
				hops := strings.Split(value, ",")
				if len(hops) > 1 {
					current.multiHopJump = true
				}
				current.proxyJump = strings.TrimSpace(hops[0])
			}
		}
	}

	// 过滤掉没有 HostName 的条目
	var result []sshConfigHost
	for _, h := range hosts {
		if h.hostName != "" {
			result = append(result, h)
		}
	}
	return result
}

// splitDirective 将 SSH Config 行拆分为 key 和 value
// 支持 "Key Value"、"Key=Value" 和 "Key = Value" 三种格式
func splitDirective(line string) (string, string) {
	// keyword 是第一个 token，以空白或 = 结束
	idx := strings.IndexAny(line, " \t=")
	if idx <= 0 {
		return "", ""
	}
	key := line[:idx]
	rest := line[idx:]
	// 跳过分隔符：可选空白 + 可选 = + 可选空白
	rest = strings.TrimLeft(rest, " \t")
	if len(rest) > 0 && rest[0] == '=' {
		rest = rest[1:]
	}
	rest = strings.TrimLeft(rest, " \t")
	if rest == "" {
		return "", ""
	}
	return key, rest
}

// expandPath 展开路径中的 ~ 为 home 目录
func expandPath(path string) string {
	if path == "~" {
		home, err := os.UserHomeDir()
		if err != nil {
			return path
		}
		return home
	}
	if strings.HasPrefix(path, "~/") || strings.HasPrefix(path, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil {
			return path
		}
		return filepath.Join(home, path[2:])
	}
	return path
}

// DetectSSHConfigPath 检测 SSH Config 默认路径
func DetectSSHConfigPath() string {
	paths := sshConfigImporter{}.DetectDefaultPaths()
	if len(paths) == 0 {
		return ""
	}
	return paths[0]
}
