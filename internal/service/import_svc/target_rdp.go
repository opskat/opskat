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
	oldCfg, err := existing.GetRDPConfig()
	if err != nil {
		return fmt.Errorf("读取已有配置失败: %w", err)
	}
	mergeRDPConfigOnOverwrite(oldCfg, rdpCfg)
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

func (rdpImportTarget) ResolveReferences(context.Context, []*asset_entity.Asset, map[string]int64, map[int64]*asset_entity.Asset, []pendingReference) ([]int64, error) {
	return nil, nil
}

// mergeRDPConfigOnOverwrite 覆盖导入 RDP 时非破坏性地保留既有认证与扩展字段（Proxy/ProxyChain/SSHAssetID/未指定分辨率）。
func mergeRDPConfigOnOverwrite(oldCfg, newCfg *asset_entity.RDPConfig) {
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

// rdpAssetKey RDP 资产去重键：host、port、domain、username。
func rdpAssetKey(host string, port int, domain, username string) string {
	return fmt.Sprintf("%s\x00%d\x00%s\x00%s", host, port, domain, username)
}

func listRDPAssets(ctx context.Context) ([]*asset_entity.Asset, error) {
	return asset_svc.Asset().List(ctx, asset_entity.AssetTypeRDP, 0)
}
