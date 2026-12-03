package import_svc

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/service/asset_svc"
)

// rdpImportPayload RDP 导入源解析出的类型专属数据载荷
type rdpImportPayload struct {
	Host              string
	Port              int
	Username          string
	Domain            string
	Width             int   // 0 表示导入源未指定
	Height            int   // 0 表示导入源未指定
	Clipboard         *bool // nil 表示导入源未指定
	PlainPassword     string
	EncryptedPassword string
}

// summary RDP 只支持密码认证
func (p *rdpImportPayload) summary() entrySummary {
	return entrySummary{Host: p.Host, Port: p.Port, Username: p.Username, AuthType: asset_entity.AuthTypePassword}
}

// rdpDefaultPort RDP 导入源未写端口时的缺省值，取自资产类型处理器，与手工新建一致
var rdpDefaultPort = mustAssetTypeHandler(asset_entity.AssetTypeRDP).DefaultPort()

// rdpImportTarget 实现 RDP 资产的共享导入目标逻辑
type rdpImportTarget struct{}

var defaultRDPTarget importTarget = rdpImportTarget{}

func (rdpImportTarget) AssetType() string { return asset_entity.AssetTypeRDP }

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
	// 导入源未指定剪贴板时与手工新建一致，默认开启
	clipboard := true
	if p.Clipboard != nil {
		clipboard = *p.Clipboard
	}
	rdpCfg := &asset_entity.RDPConfig{
		Host:      p.Host,
		Port:      p.Port,
		Username:  p.Username,
		Password:  p.EncryptedPassword,
		Domain:    p.Domain,
		Width:     p.Width,
		Height:    p.Height,
		Clipboard: clipboard,
	}
	applyRDPDefaultSize(rdpCfg)
	asset := &asset_entity.Asset{
		Name:    name,
		Type:    asset_entity.AssetTypeRDP,
		GroupID: groupID,
		Icon:    asset_entity.RDPDefaultIcon,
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
	rdpCfg, err := existing.GetRDPConfig()
	if err != nil {
		return fmt.Errorf("读取已有配置失败: %w", err)
	}
	applyRDPImportOnOverwrite(rdpCfg, p)
	existing.Name = name
	if groupID != 0 {
		existing.GroupID = groupID
	}
	if err := existing.SetRDPConfig(rdpCfg); err != nil {
		return fmt.Errorf("序列化配置失败: %w", err)
	}
	return nil
}

// applyRDPImportOnOverwrite 覆盖导入：以已有配置为底，只写入导入源拥有的字段；
// 不在下列清单里的字段（含以后新增的）一律原样保留，不会被覆盖导入静默擦除。
//
// 导入源拥有的字段：
//   - 连接地址 Host、Port、Username、Domain：总是取导入值（Domain 参与去重键，命中的旧资产归一化后同值）。
//   - 认证组 Password、CredentialID：仅当导入项带密码时覆盖（写入新密码并清空 CredentialID，
//     避免旧统一凭证遮蔽新密码）；不带密码时整组保留。
//   - Width、Height：各自仅在导入源给出（非 0）时覆盖。
//   - Clipboard：仅在导入源明确给出（.rdp 写了 redirectclipboard、Excel 剪贴板列非空）时覆盖。
//
// 其余字段（SSHAssetID、Proxy、ProxyChain 等）导入源不拥有，始终保留。
// 旧资产没有分辨率时补默认分辨率，与新建一致。
func applyRDPImportOnOverwrite(cfg *asset_entity.RDPConfig, p *rdpImportPayload) {
	cfg.Host = p.Host
	cfg.Port = p.Port
	cfg.Username = p.Username
	cfg.Domain = p.Domain
	if p.EncryptedPassword != "" {
		cfg.Password = p.EncryptedPassword
		cfg.CredentialID = 0
	}
	if p.Width > 0 {
		cfg.Width = p.Width
	}
	if p.Height > 0 {
		cfg.Height = p.Height
	}
	if p.Clipboard != nil {
		cfg.Clipboard = *p.Clipboard
	}
	applyRDPDefaultSize(cfg)
}

// applyRDPDefaultSize 未指定分辨率时补默认分辨率。
func applyRDPDefaultSize(cfg *asset_entity.RDPConfig) {
	if cfg.Width == 0 {
		cfg.Width = asset_entity.RDPDefaultWidth
	}
	if cfg.Height == 0 {
		cfg.Height = asset_entity.RDPDefaultHeight
	}
}

// rdpAssetKey RDP 资产去重键：host、port、domain、username。
func rdpAssetKey(host string, port int, domain, username string) string {
	return fmt.Sprintf("%s\x00%d\x00%s\x00%s", host, port, domain, username)
}

func listRDPAssets(ctx context.Context) ([]*asset_entity.Asset, error) {
	return asset_svc.Asset().List(ctx, asset_entity.AssetTypeRDP, 0)
}
