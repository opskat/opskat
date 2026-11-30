package import_svc

import (
	"context"
	"fmt"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/service/asset_svc"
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
	return nil, "", fmt.Errorf("RDP 文件导入源不支持模板导出")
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

// rdpImportPayload RDP 导入源解析出的类型专属数据载荷
type rdpImportPayload struct {
	Host              string
	Port              int
	Username          string
	Domain            string
	Width             int
	Height            int
	Clipboard         bool
	PlainPassword     string
	EncryptedPassword string
}

// rdpImportTarget 实现 RDP 资产的共享导入目标逻辑
type rdpImportTarget struct{}

var defaultRDPTarget importTarget = rdpImportTarget{}

func (rdpImportTarget) LoadExisting(ctx context.Context) (*existingAssetIndex, error) {
	assets, err := listRDPAssets(ctx)
	if err != nil {
		return nil, fmt.Errorf("查询已有资产失败: %w", err)
	}
	byKey := make(map[string]*asset_entity.Asset, len(assets))
	usedNames := make(map[string]bool, len(assets))
	for _, asset := range assets {
		usedNames[asset.Name] = true
		cfg, err := asset.GetRDPConfig()
		if err != nil || cfg == nil {
			continue
		}
		username, domain := normalizeRDPUsername(cfg.Username, cfg.Domain)
		// 手工创建的资产可能把 DOMAIN\user 整体存在 Username、Domain 留空；
		// 与导入侧同一归一化，保证去重键形态一致。
		byKey[rdpAssetKey(cfg.Host, cfg.Port, domain, username)] = asset
	}
	return &existingAssetIndex{
		all:       assets,
		byKey:     byKey,
		usedNames: usedNames,
	}, nil
}

func (rdpImportTarget) DedupKey(entry *ParsedEntry) string {
	p, ok := entry.payload.(*rdpImportPayload)
	if !ok || p == nil || p.Host == "" {
		return ""
	}
	return rdpAssetKey(p.Host, p.Port, p.Domain, p.Username)
}

func (rdpImportTarget) PrepareEntry(entry *ParsedEntry) error {
	p, ok := entry.payload.(*rdpImportPayload)
	if !ok || p == nil {
		return fmt.Errorf("无效的 RDP 导入数据")
	}
	if p.PlainPassword != "" {
		encrypted, err := encryptPassword(p.PlainPassword)
		if err != nil {
			return fmt.Errorf("加密密码失败: %w", err)
		}
		p.EncryptedPassword = encrypted
	}
	return nil
}

func (rdpImportTarget) BuildNewAsset(entry *ParsedEntry, name string, groupID int64) (*asset_entity.Asset, error) {
	p, ok := entry.payload.(*rdpImportPayload)
	if !ok || p == nil {
		return nil, fmt.Errorf("无效的 RDP 导入数据")
	}
	width, height := p.Width, p.Height
	if width == 0 {
		width = 1280
	}
	if height == 0 {
		height = 720
	}
	rdpCfg := &asset_entity.RDPConfig{
		Host:      p.Host,
		Port:      p.Port,
		Username:  p.Username,
		Password:  p.EncryptedPassword,
		Domain:    p.Domain,
		Width:     width,
		Height:    height,
		Clipboard: p.Clipboard,
	}
	asset := &asset_entity.Asset{
		Name:    name,
		Type:    asset_entity.AssetTypeRDP,
		GroupID: groupID,
		Icon:    "monitor-up",
	}
	if err := asset.SetRDPConfig(rdpCfg); err != nil {
		return nil, fmt.Errorf("序列化配置失败: %w", err)
	}
	return asset, nil
}

func (rdpImportTarget) MergeOverwrite(existing *asset_entity.Asset, entry *ParsedEntry, name string, groupID int64) error {
	p, ok := entry.payload.(*rdpImportPayload)
	if !ok || p == nil {
		return fmt.Errorf("无效的 RDP 导入数据")
	}
	rdpCfg := &asset_entity.RDPConfig{
		Host:      p.Host,
		Port:      p.Port,
		Username:  p.Username,
		Password:  p.EncryptedPassword,
		Domain:    p.Domain,
		Width:     p.Width,
		Height:    p.Height,
		Clipboard: p.Clipboard,
	}
	if oldCfg, err := existing.GetRDPConfig(); err == nil && oldCfg != nil {
		mergeRDPConfigOnOverwrite(oldCfg, rdpCfg)
	}
	if rdpCfg.Width == 0 {
		rdpCfg.Width = 1280
	}
	if rdpCfg.Height == 0 {
		rdpCfg.Height = 720
	}
	existing.Name = name
	if groupID != 0 {
		existing.GroupID = groupID
	}
	if err := existing.SetRDPConfig(rdpCfg); err != nil {
		return fmt.Errorf("序列化配置失败: %w", err)
	}
	return nil
}

func (rdpImportTarget) ResolveReferences(context.Context, []*asset_entity.Asset, map[string]int64, map[int64]*asset_entity.Asset, []pendingReference) []int64 {
	return nil
}

// mergeRDPConfigOnOverwrite 覆盖导入 RDP 时非破坏性地保留既有认证与扩展字段（Proxy/ProxyChain/SSHAssetID/未指定分辨率）。
func mergeRDPConfigOnOverwrite(oldCfg, newCfg *asset_entity.RDPConfig) {
	if oldCfg == nil || newCfg == nil {
		return
	}
	newHasAuthMaterial := newCfg.Password != "" || newCfg.CredentialID != 0
	if !newHasAuthMaterial {
		newCfg.Password = oldCfg.Password
		newCfg.CredentialID = oldCfg.CredentialID
	}
	if newCfg.Width == 0 && oldCfg.Width > 0 {
		newCfg.Width = oldCfg.Width
	}
	if newCfg.Height == 0 && oldCfg.Height > 0 {
		newCfg.Height = oldCfg.Height
	}
	if newCfg.SSHAssetID == 0 {
		newCfg.SSHAssetID = oldCfg.SSHAssetID
	}
	if newCfg.Proxy == nil && oldCfg.Proxy != nil {
		proxyCopy := *oldCfg.Proxy
		newCfg.Proxy = &proxyCopy
	}
	if (newCfg.ProxyChain == nil || len(newCfg.ProxyChain.Layers) == 0) &&
		oldCfg.ProxyChain != nil && len(oldCfg.ProxyChain.Layers) > 0 {
		layersCopy := append([]asset_entity.ProxyChainLayer(nil), oldCfg.ProxyChain.Layers...)
		newCfg.ProxyChain = &asset_entity.ProxyChainConfig{Layers: layersCopy}
	}
}

// RDPFileData 一个待导入的 .rdp 文件（保留旧类型供 Stage 1 兼容编译）
type RDPFileData struct {
	Filename string `json:"filename"`
	Content  []byte `json:"content"`
}

// RDPFilePreviewResult RDP 文件预览结果（保留旧类型供 Stage 1 兼容编译）
type RDPFilePreviewResult struct {
	Preview  *PreviewResult `json:"preview"`
	SourceID string         `json:"sourceId"`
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
	// redirectclipboard 缺省视为开启（与 mstsc 默认一致）；仅在显式为 0 时关闭
	entry.Clipboard = true
	if v, ok := props["redirectclipboard"]; ok && v == "0" {
		entry.Clipboard = false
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
	Clipboard bool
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

// rdpAssetKey RDP 资产去重键：host、port、domain、username。
func rdpAssetKey(host string, port int, domain, username string) string {
	return fmt.Sprintf("%s\x00%d\x00%s\x00%s", host, port, domain, username)
}

func listRDPAssets(ctx context.Context) ([]*asset_entity.Asset, error) {
	return asset_svc.Asset().List(ctx, asset_entity.AssetTypeRDP, 0)
}

// rdpEntryName 由文件名生成资产名称（去掉 .rdp 扩展名）
func rdpEntryName(filename string) string {
	name := filepath.Base(filename)
	name = strings.TrimSuffix(name, filepath.Ext(name))
	return strings.TrimSpace(name)
}

func rdpFilesToSourceFiles(files []RDPFileData) []SourceFile {
	out := make([]SourceFile, len(files))
	for i, f := range files {
		out[i] = SourceFile{Name: f.Filename, Content: f.Content}
	}
	return out
}

// PreviewRDPFiles 解析选中的 .rdp 文件列表，返回预览数据并缓存导入会话（不写数据库）。
// 保留旧签名作为统一 PreviewSource 的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func PreviewRDPFiles(ctx context.Context, files []RDPFileData) (*RDPFilePreviewResult, error) {
	env, err := PreviewSource(ctx, SourceIDRDPFile, rdpFilesToSourceFiles(files))
	if err != nil {
		return nil, err
	}
	return &RDPFilePreviewResult{Preview: env.Preview, SourceID: env.SessionID}, nil
}

// ImportRDPSelected 导入用户选中的 .rdp 条目为 RDP 资产。
// 保留旧签名作为新管道的薄包装，供 Stage 1 期间 settings.go 兼容编译。
func ImportRDPSelected(ctx context.Context, files []RDPFileData, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	return executeImporter(ctx, rdpFileImporter{}, rdpFilesToSourceFiles(files), selectedIndexes, opts)
}

// RDPImportSessionData 按 sourceID 取回预览阶段缓存的文件列表（委托给统一会话）。
func RDPImportSessionData(id string) ([]RDPFileData, bool) {
	sess, ok := defaultSessionStore.Get(id)
	if !ok || sess.SourceID != SourceIDRDPFile {
		return nil, false
	}
	out := make([]RDPFileData, len(sess.Files))
	for i, f := range sess.Files {
		out[i] = RDPFileData{Filename: f.Name, Content: f.Content}
	}
	return out, true
}

// DeleteRDPImportSession 释放导入会话缓存（委托给统一会话）。
func DeleteRDPImportSession(id string) {
	CancelSession(id)
}
