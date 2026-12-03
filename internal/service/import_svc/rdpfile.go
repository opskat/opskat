package import_svc

import (
	"fmt"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

func init() {
	RegisterImporter(rdpFileImporter{})
}

type rdpFileImporter struct{}

func (rdpFileImporter) Descriptor() ImporterDescriptor {
	return ImporterDescriptor{
		ID:        SourceIDRDPFile,
		AssetType: asset_entity.AssetTypeRDP,
		FileFilters: []FileFilter{
			{DisplayName: "RDP Files", Pattern: "*.rdp"},
			{DisplayName: "All Files", Pattern: "*"},
		},
		Extensions:  []string{".rdp"},
		MultiFile:   true,
		CanDetect:   false,
		NeedsSecret: false,
		HasTemplate: false,
		Order:       40,
	}
}

func (rdpFileImporter) DetectDefaultPaths() []string {
	return nil
}

func (rdpFileImporter) Template() ([]byte, string, error) {
	return nil, "", fmt.Errorf("不支持导出 RDP 文件模板")
}

func (rdpFileImporter) Parse(files []SourceFile, _ ParseOptions) (*ParsedBatch, error) {
	entries := make([]ParsedEntry, 0, len(files))
	for i, file := range files {
		name := rdpEntryName(file.Name)
		if name == "" {
			name = fmt.Sprintf("rdp-%d", i+1)
		}
		entry, err := parseRDPFile(file.Content)
		if err != nil {
			entries = append(entries, ParsedEntry{
				Index:     i,
				AssetType: asset_entity.AssetTypeRDP,
				Name:      name,
				Reason:    err.Error(),
			})
			continue
		}
		port := entry.Port
		if port == 0 {
			port = 3389
		}
		reason := ""
		// 与导入端校验对称：缺用户名的条目预览即失败，不能勾选导入
		if entry.Username == "" {
			reason = "缺少用户名"
		}
		entries = append(entries, ParsedEntry{
			Index:     i,
			AssetType: asset_entity.AssetTypeRDP,
			Name:      name,
			Host:      entry.Host,
			Port:      port,
			Username:  entry.Username,
			AuthType:  asset_entity.AuthTypePassword,
			Reason:    reason,
			Warning:   entry.Warning,
			payload: &rdpImportPayload{
				Host:      entry.Host,
				Port:      port,
				Username:  entry.Username,
				Domain:    entry.Domain,
				Width:     entry.Width,
				Height:    entry.Height,
				Clipboard: entry.Clipboard,
			},
		})
	}

	return &ParsedBatch{
		Entries: entries,
		target:  defaultRDPTarget,
	}, nil
}

// parseRDPFile 解析单个 .rdp 文件内容为待导入条目。
//
// .rdp 是 Microsoft 的 key:type:value 文本格式（type: s=字符串, i=整数），
// 每行一个属性；旧版 mstsc 可能存为 UTF-16LE。仅提取 OpsKat RDP 资产支持的
// 字段，其余（网关、驱动器重定向等）忽略。
func parseRDPFile(content []byte) (parsedRDPEntry, error) {
	text := decodeRDPText(content)
	props := make(map[string]string)
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, "\r")
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// 值本身可能含冒号（IPv6 地址、URL），最多切 3 段
		parts := strings.SplitN(line, ":", 3)
		if len(parts) != 3 {
			continue
		}
		key, typ, value := strings.ToLower(strings.TrimSpace(parts[0])), parts[1], parts[2]
		if typ != "s" && typ != "i" {
			continue
		}
		props[key] = value
	}

	entry := parsedRDPEntry{}
	address := props["full address"]
	if address == "" {
		return entry, fmt.Errorf("缺少 full address")
	}
	var err error
	entry.Host, entry.Port, err = splitRDPAddress(address)
	if err != nil {
		return entry, err
	}
	entry.Username, entry.Domain = normalizeRDPUsername(props["username"], props["domain"])
	// server port 显式存在时必须是 1..65535 的整数；缺省则沿用 full address 解析出的端口
	if v, ok := props["server port"]; ok {
		port, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || port < 1 || port > 65535 {
			return entry, fmt.Errorf("server port 无效: %s", v)
		}
		entry.Port = port
	}
	entry.Width = parseIntProp(props, "desktopwidth")
	entry.Height = parseIntProp(props, "desktopheight")
	// redirectclipboard 只有写明时才算导入源指定了剪贴板（显式 0 关闭，其余开启）；
	// 缺省留空，新建时按默认开启、覆盖时保留已有设置。
	if v, ok := props["redirectclipboard"]; ok {
		on := v != "0"
		entry.Clipboard = &on
	}
	if strings.TrimSpace(props["gatewayhostname"]) != "" {
		entry.Warning = appendWarning(entry.Warning, "包含 RD 网关配置，暂不支持自动导入")
	}
	return entry, nil
}

type parsedRDPEntry struct {
	Host      string
	Port      int
	Username  string
	Domain    string
	Width     int
	Height    int
	Clipboard *bool
	Warning   string
}

// decodeRDPText 按 BOM 判定编码：UTF-16LE（旧版 mstsc）或 UTF-8。
func decodeRDPText(content []byte) string {
	if len(content) >= 2 && content[0] == 0xFF && content[1] == 0xFE {
		u16 := make([]uint16, 0, len(content)/2)
		for i := 2; i+1 < len(content); i += 2 {
			u16 = append(u16, uint16(content[i])|uint16(content[i+1])<<8)
		}
		return string(utf16.Decode(u16))
	}
	if len(content) >= 3 && content[0] == 0xEF && content[1] == 0xBB && content[2] == 0xBF {
		content = content[3:]
	}
	return string(content)
}

// splitRDPAddress 拆分可选的 host:port；裸 IPv6 保持为主机地址。
func splitRDPAddress(address string) (string, int, error) {
	address = strings.TrimSpace(address)
	if address == "" {
		return "", 0, fmt.Errorf("RDP 地址为空")
	}
	if strings.Count(address, ":") == 0 {
		return address, 0, nil
	}
	if strings.Count(address, ":") > 1 && !strings.HasPrefix(address, "[") {
		if net.ParseIP(address) == nil {
			return "", 0, fmt.Errorf("RDP 地址格式无效: %s", address)
		}
		return address, 0, nil
	}
	host, portText, err := net.SplitHostPort(address)
	if err != nil || strings.TrimSpace(host) == "" {
		return "", 0, fmt.Errorf("RDP 地址端口格式无效: %s", address)
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port <= 0 || port > 65535 {
		return "", 0, fmt.Errorf("RDP 地址端口无效: %s", portText)
	}
	return strings.TrimSpace(host), port, nil
}

// normalizeRDPUsername 统一处理 DOMAIN\user；显式 domain 列/属性优先。
func normalizeRDPUsername(username, domain string) (string, string) {
	username = strings.TrimSpace(username)
	domain = strings.TrimSpace(domain)
	if i := strings.Index(username, `\`); i > 0 {
		if domain == "" {
			domain = strings.TrimSpace(username[:i])
		}
		username = strings.TrimSpace(username[i+1:])
	}
	return username, domain
}

func parseIntProp(props map[string]string, key string) int {
	port, err := strconv.Atoi(props[key])
	if err != nil {
		return 0
	}
	return port
}

// rdpEntryName 由文件名生成资产名称（去掉 .rdp 扩展名）
func rdpEntryName(filename string) string {
	name := filepath.Base(filename)
	name = strings.TrimSuffix(name, filepath.Ext(name))
	return strings.TrimSpace(name)
}
