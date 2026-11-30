package import_svc

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

func init() {
	RegisterImporter(tabbyImporter{})
}

type tabbyImporter struct{}

func (tabbyImporter) Descriptor() ImporterDescriptor {
	return ImporterDescriptor{
		ID:        SourceIDTabby,
		AssetType: asset_entity.AssetTypeSSH,
		FileFilters: []FileFilter{
			{DisplayName: "YAML Files", Pattern: "*.yaml;*.yml"},
			{DisplayName: "All Files", Pattern: "*"},
		},
		Extensions:  []string{".yaml", ".yml"},
		MultiFile:   false,
		CanDetect:   true,
		NeedsSecret: true,
		HasTemplate: false,
		Order:       20,
	}
}

func (tabbyImporter) DetectDefaultPaths() []string {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = ""
	}
	return detectTabbyConfigPaths(
		runtime.GOOS,
		homeDir,
		os.Getenv("APPDATA"),
		os.Getenv("XDG_CONFIG_HOME"),
		os.Stat,
	)
}

func detectTabbyConfigPaths(goos, homeDir, appData, xdgConfigHome string, statFn func(string) (os.FileInfo, error)) []string {
	var candidates []string
	switch goos {
	case "darwin":
		if homeDir != "" {
			candidates = append(candidates, filepath.Join(homeDir, "Library", "Application Support", "tabby", "config.yaml"))
		}
	case "windows":
		if appData != "" {
			candidates = append(candidates, filepath.Join(appData, "Tabby", "config.yaml"))
		}
	case "linux":
		if xdgConfigHome != "" {
			candidates = append(candidates, filepath.Join(xdgConfigHome, "tabby", "config.yaml"))
		}
		if homeDir != "" {
			candidates = append(candidates, filepath.Join(homeDir, ".config", "tabby", "config.yaml"))
		}
	}

	var found []string
	seen := make(map[string]bool, len(candidates))
	for _, path := range candidates {
		if seen[path] {
			continue
		}
		seen[path] = true
		if _, err := statFn(path); err == nil {
			found = append(found, path)
		}
	}
	return found
}

// DetectTabbyConfigPath 检测 Tabby 配置文件默认路径（从 app 层收口到 service 层）。
func DetectTabbyConfigPath() string {
	paths := tabbyImporter{}.DetectDefaultPaths()
	if len(paths) == 0 {
		return ""
	}
	return paths[0]
}

func (tabbyImporter) Template() ([]byte, string, error) {
	return nil, "", fmt.Errorf("Tabby 导入源不支持模板导出")
}

func (tabbyImporter) Parse(files []SourceFile, opts ParseOptions) (*ParsedBatch, error) {
	if len(files) == 0 {
		return nil, fmt.Errorf("未提供 Tabby 配置文件")
	}
	var cfg tabbyConfig
	if err := yaml.Unmarshal(files[0].Content, &cfg); err != nil {
		return nil, fmt.Errorf("解析 Tabby 配置失败: %w", err)
	}

	hasVault := cfg.Vault != nil && cfg.Vault.Contents != ""

	var vaultSecrets map[string]vaultSecretInfo
	if opts.Passphrase != "" && hasVault {
		vault, err := decryptTabbyVault(cfg.Vault, opts.Passphrase)
		if err != nil {
			return nil, fmt.Errorf("解密 Tabby vault 失败: %w", err)
		}
		vaultSecrets = buildVaultSecretMap(vault)
	}

	tabbyGroupMap := make(map[string]string, len(cfg.Groups))
	groups := make([]PreviewGroup, 0, len(cfg.Groups))
	for _, g := range cfg.Groups {
		tabbyGroupMap[g.ID] = g.Name
		groups = append(groups, PreviewGroup(g))
	}

	var entries []ParsedEntry
	idx := 0
	for _, p := range cfg.Profiles {
		if p.Type != "ssh" {
			continue
		}
		host := strings.TrimSpace(p.Options.Host)
		port := p.Options.Port
		username := strings.TrimSpace(p.Options.User)
		if port == 0 {
			port = 22
		}
		if username == "" {
			username = "root"
		}
		name := strings.TrimSpace(p.Name)
		if name == "" {
			name = fmt.Sprintf("%s@%s:%d", username, host, port)
		}

		reason := ""
		if host == "" {
			reason = "host 为空"
		}

		warning := ""
		if len(p.Options.ForwardedPorts) > 0 {
			warning = appendWarning(warning, "包含端口转发配置，暂不支持自动导入")
		}

		groupName := ""
		var groupPath []string
		if p.Group != "" {
			groupName = tabbyGroupMap[p.Group]
			if groupName != "" {
				groupPath = []string{groupName}
			}
		}

		privateKeys := tabbyPrivateKeys(p.Options)
		authType := tabbyAuthType(p.Options)

		var proxyCfg *asset_entity.ProxyConfig
		if p.Options.SocksProxyHost != "" {
			proxyPort := p.Options.SocksProxyPort
			if proxyPort == 0 {
				proxyPort = 1080
			}
			proxyCfg = &asset_entity.ProxyConfig{
				Type: "socks5",
				Host: p.Options.SocksProxyHost,
				Port: proxyPort,
			}
		}

		payload := &sshImportPayload{
			Host:        host,
			Port:        port,
			Username:    username,
			AuthType:    authType,
			PrivateKeys: privateKeys,
			Proxy:       proxyCfg,
		}

		hasPassword := hasVault
		if vaultSecrets != nil {
			hasPassword = false
			if secret, ok := vaultSecrets[p.ID]; ok && secret.Value != "" {
				hasPassword = true
				if secret.Type == "ssh:key-passphrase" && authType == asset_entity.AuthTypeKey {
					payload.PlainKeyPassphrase = secret.Value
				} else {
					payload.PlainPassword = secret.Value
				}
			}
		}

		entries = append(entries, ParsedEntry{
			Index:       idx,
			AssetType:   asset_entity.AssetTypeSSH,
			Name:        name,
			Host:        host,
			Port:        port,
			Username:    username,
			AuthType:    authType,
			HasPassword: hasPassword,
			GroupID:     p.Group,
			GroupName:   groupName,
			GroupPath:   groupPath,
			Reason:      reason,
			Warning:     warning,
			RefName:     p.Name,
			JumpHostRef: p.Options.JumpHost,
			payload:     payload,
		})
		idx++
	}

	return &ParsedBatch{
		Groups:   groups,
		Entries:  entries,
		HasVault: hasVault,
		target:   defaultSSHTarget,
	}, nil
}

// tabbyConfig Tabby 配置文件顶层结构
type tabbyConfig struct {
	Profiles []tabbyProfile    `yaml:"profiles"`
	Groups   []tabbyGroup      `yaml:"groups"`
	Vault    *tabbyStoredVault `yaml:"vault"`
}

// tabbyGroup Tabby 分组定义
type tabbyGroup struct {
	ID   string `yaml:"id"`
	Name string `yaml:"name"`
}

// tabbyProfile Tabby profile 配置
type tabbyProfile struct {
	Type    string       `yaml:"type"`
	Name    string       `yaml:"name"`
	Icon    string       `yaml:"icon"`
	Color   string       `yaml:"color"`
	Group   string       `yaml:"group"`
	ID      string       `yaml:"id"`
	Weight  int          `yaml:"weight"`
	Options tabbyOptions `yaml:"options"`
}

// tabbyOptions Tabby SSH 选项
type tabbyOptions struct {
	Host           string               `yaml:"host"`
	Port           int                  `yaml:"port"`
	User           string               `yaml:"user"`
	Auth           string               `yaml:"auth"`
	PrivateKey     string               `yaml:"privateKey"`
	PrivateKeys    []string             `yaml:"privateKeys"`
	ForwardedPorts []tabbyForwardedPort `yaml:"forwardedPorts"`
	SocksProxyHost string               `yaml:"socksProxyHost"`
	SocksProxyPort int                  `yaml:"socksProxyPort"`
	JumpHost       string               `yaml:"jumpHost"`
}

// tabbyForwardedPort Tabby 端口转发
type tabbyForwardedPort struct {
	Type       string `yaml:"type"`
	Host       string `yaml:"host"`
	Port       int    `yaml:"port"`
	TargetHost string `yaml:"targetAddress"`
	TargetPort int    `yaml:"targetPort"`
}

// PreviewTabbyConfig 解析 Tabby 配置，返回预览数据（不写数据库）。
// 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func PreviewTabbyConfig(ctx context.Context, data []byte) (*PreviewResult, error) {
	return previewImporter(ctx, tabbyImporter{}, []SourceFile{{Name: "config.yaml", Content: data}})
}

// ImportTabbySelected 导入用户选中的 Tabby 连接。
// 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func ImportTabbySelected(ctx context.Context, data []byte, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	return executeImporter(ctx, tabbyImporter{}, []SourceFile{{Name: "config.yaml", Content: data}}, selectedIndexes, opts)
}

func mapAuthType(tabbyAuth string) string {
	switch strings.ToLower(strings.TrimSpace(tabbyAuth)) {
	case "key", "privatekey", "private_key", "publickey", "public_key":
		return asset_entity.AuthTypeKey
	case "password":
		return asset_entity.AuthTypePassword
	default:
		return asset_entity.AuthTypePassword
	}
}

func tabbyAuthType(opts tabbyOptions) string {
	authType := mapAuthType(opts.Auth)
	if authType == asset_entity.AuthTypePassword && strings.TrimSpace(opts.Auth) == "" && len(tabbyPrivateKeys(opts)) > 0 {
		return asset_entity.AuthTypeKey
	}
	return authType
}

func tabbyPrivateKeys(opts tabbyOptions) []string {
	keys := make([]string, 0, 1+len(opts.PrivateKeys))
	keys = append(keys, opts.PrivateKey)
	keys = append(keys, opts.PrivateKeys...)

	privateKeys := make([]string, 0, len(keys))
	for _, pk := range keys {
		pk = normalizeTabbyPrivateKey(pk)
		if pk != "" {
			privateKeys = append(privateKeys, pk)
		}
	}
	return privateKeys
}

func normalizeTabbyPrivateKey(path string) string {
	path = strings.TrimPrefix(strings.TrimSpace(path), "file://")
	if decoded, err := url.PathUnescape(path); err == nil {
		path = decoded
	}
	if len(path) >= 3 && path[0] == '/' && path[2] == ':' && isASCIIAlpha(path[1]) {
		path = path[1:]
	}
	return path
}

func isASCIIAlpha(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}
