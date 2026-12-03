package import_svc

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/service/asset_svc"
)

// sshImportPayload SSH 导入源解析出的类型专属数据载荷
type sshImportPayload struct {
	Host                string
	Port                int
	Username            string
	AuthType            string
	PrivateKeys         []string
	Proxy               *asset_entity.ProxyConfig
	PlainPassword       string
	PlainKeyPassphrase  string
	EncryptedPassword   string
	EncryptedPassphrase string
}

func (p *sshImportPayload) summary() entrySummary {
	return entrySummary{Host: p.Host, Port: p.Port, Username: p.Username, AuthType: p.AuthType}
}

// sshImportTarget 实现 SSH 资产的共享导入目标逻辑（去重、加密、新建、非破坏性合并、跳板机回填）
type sshImportTarget struct{}

var defaultSSHTarget importTarget = sshImportTarget{}

func (sshImportTarget) AssetType() string { return asset_entity.AssetTypeSSH }

func (sshImportTarget) LoadExisting(ctx context.Context) (*existingAssetIndex, error) {
	assets, err := listSSHAssets(ctx)
	if err != nil {
		return nil, err
	}
	usedNames := make(map[string]bool, len(assets))
	for _, a := range assets {
		usedNames[a.Name] = true
	}
	return &existingAssetIndex{
		all:       assets,
		byKey:     buildSSHAssetMap(assets),
		usedNames: usedNames,
	}, nil
}

func (sshImportTarget) DedupKey(entry *ParsedEntry) string {
	p, ok := entry.payload.(*sshImportPayload)
	if !ok || p == nil || p.Host == "" {
		return ""
	}
	return sshAssetKey(p.Host, p.Port, p.Username)
}

func (sshImportTarget) PrepareEntry(entry *ParsedEntry) error {
	p, ok := entry.payload.(*sshImportPayload)
	if !ok || p == nil {
		return fmt.Errorf("无效的 SSH 导入数据")
	}
	if p.PlainPassword != "" {
		encrypted, err := encryptPassword(p.PlainPassword)
		if err != nil {
			return fmt.Errorf("加密密码失败: %w", err)
		}
		p.EncryptedPassword = encrypted
	}
	if p.PlainKeyPassphrase != "" {
		encrypted, err := encryptPassword(p.PlainKeyPassphrase)
		if err != nil {
			return fmt.Errorf("加密密钥口令失败: %w", err)
		}
		p.EncryptedPassphrase = encrypted
	}
	return nil
}

func (sshImportTarget) BuildNewAsset(entry *ParsedEntry, name string, groupID int64) (*asset_entity.Asset, error) {
	p, ok := entry.payload.(*sshImportPayload)
	if !ok || p == nil {
		return nil, fmt.Errorf("无效的 SSH 导入数据")
	}
	sshCfg := buildSSHConfigFromPayload(p)
	asset := &asset_entity.Asset{
		Name:    name,
		Type:    asset_entity.AssetTypeSSH,
		GroupID: groupID,
		Icon:    "server",
	}
	if err := asset.SetSSHConfig(sshCfg); err != nil {
		return nil, fmt.Errorf("序列化配置失败: %w", err)
	}
	return asset, nil
}

func (sshImportTarget) MergeOverwrite(existing *asset_entity.Asset, entry *ParsedEntry, name string, groupID int64) error {
	p, ok := entry.payload.(*sshImportPayload)
	if !ok || p == nil {
		return fmt.Errorf("无效的 SSH 导入数据")
	}
	cfg, err := existing.GetSSHConfig()
	if err != nil {
		return fmt.Errorf("读取已有配置失败: %w", err)
	}
	// 跳板机引用要到 ResolveReferences 才解析成资产 ID，这里只凭「导入项是否声明了路由」决定取舍，
	// 保证旧路由在回填前就已被丢弃。
	importedRouting := p.Proxy != nil || entry.JumpHostRef != ""
	applySSHImportOnOverwrite(cfg, p, importedRouting)

	existing.Name = name
	if groupID != 0 {
		existing.GroupID = groupID
	}
	if err := existing.SetSSHConfig(cfg); err != nil {
		return fmt.Errorf("序列化配置失败: %w", err)
	}
	return nil
}

func (sshImportTarget) ResolveReferences(
	ctx context.Context,
	existingAll []*asset_entity.Asset,
	refNameToID map[string]int64,
	writtenAssets map[int64]*asset_entity.Asset,
	refs []pendingReference,
) ([]int64, error) {
	var updatedIDs []int64
	for _, ref := range refs {
		jumpAssetID, ok := refNameToID[ref.jumpHostRef]
		if !ok {
			jumpAssetID = findAssetIDByName(existingAll, ref.jumpHostRef)
		}
		if jumpAssetID == 0 || jumpAssetID == ref.assetID {
			continue
		}
		// pendingRefs 只登记本批已写入的资产，writtenAssets 必然命中
		asset := writtenAssets[ref.assetID]
		sshCfg, err := asset.GetSSHConfig()
		if err != nil {
			return nil, fmt.Errorf("回填跳板机失败（%s）: %w", asset.Name, err)
		}
		sshCfg.JumpHostID = jumpAssetID
		if err := asset.SetSSHConfig(sshCfg); err != nil {
			return nil, fmt.Errorf("回填跳板机失败（%s）: %w", asset.Name, err)
		}
		if err := asset_svc.Asset().UpdateWithinTransaction(ctx, asset); err != nil {
			return nil, fmt.Errorf("回填跳板机失败（%s）: %w", asset.Name, err)
		}
		if ref.wasExisting {
			updatedIDs = append(updatedIDs, asset.ID)
		}
	}
	return updatedIDs, nil
}

func buildSSHConfigFromPayload(p *sshImportPayload) *asset_entity.SSHConfig {
	var keys []string
	if len(p.PrivateKeys) > 0 {
		keys = append([]string(nil), p.PrivateKeys...)
	}
	var proxyCopy *asset_entity.ProxyConfig
	if p.Proxy != nil {
		cp := *p.Proxy
		proxyCopy = &cp
	}
	return &asset_entity.SSHConfig{
		Host:                 p.Host,
		Port:                 p.Port,
		Username:             p.Username,
		AuthType:             p.AuthType,
		Password:             p.EncryptedPassword,
		PrivateKeys:          keys,
		PrivateKeyPassphrase: p.EncryptedPassphrase,
		Proxy:                proxyCopy,
	}
}

// sshAssetKey 资产去重键：host:port:username
func sshAssetKey(host string, port int, username string) string {
	return fmt.Sprintf("%s:%d:%s", host, port, username)
}

// listSSHAssets 查询全部 SSH 资产
func listSSHAssets(ctx context.Context) ([]*asset_entity.Asset, error) {
	assets, err := asset_svc.Asset().List(ctx, asset_entity.AssetTypeSSH, 0)
	if err != nil {
		return nil, fmt.Errorf("查询已有资产失败: %w", err)
	}
	return assets, nil
}

// buildSSHAssetMap 按去重键索引资产，跳过配置解析失败的项
func buildSSHAssetMap(assets []*asset_entity.Asset) map[string]*asset_entity.Asset {
	existingMap := make(map[string]*asset_entity.Asset, len(assets))
	for _, asset := range assets {
		sshCfg, err := asset.GetSSHConfig()
		if err != nil {
			continue
		}
		existingMap[sshAssetKey(sshCfg.Host, sshCfg.Port, sshCfg.Username)] = asset
	}
	return existingMap
}

// applySSHImportOnOverwrite 覆盖导入：以已有配置为底，只写入导入源拥有的字段；
// 不在下列清单里的字段（含以后新增的）一律原样保留，不会被覆盖导入静默擦除。
//
// 导入源拥有的字段：
//   - 连接地址 Host、Port、Username：总是取导入值。
//   - 认证组：仅当导入项带认证材料（密码或私钥；导入源不产出 Agent 认证）时覆盖——
//     AuthType 取导入值；CredentialID、AgentSourceID、AgentKeyFingerprint 清空，旧统一凭证 / Agent
//     不得遮蔽新导入的凭据（也满足 validateSSHAgentContract）；Password、PrivateKeys、
//     PrivateKeyPassphrase 只覆盖导入项给出的，未给出的沿用旧值。导入项不带认证材料时整组保留。
//   - 路由组 JumpHostID、Proxy、ProxyChain：作为整体取舍。importedRouting 为 true（导入项声明了
//     跳板机或代理）时整组换成导入路由——JumpHostID 先清零、由引用回填写入，ProxyChain 清空：运行时
//     EffectiveProxyChain 只要代理链有层就忽略 JumpHostID/Proxy，保留旧链会让导入的路由静默失效；
//     否则整组保留。
//
// 其余字段（保活间隔、断线恢复目录、启动命令、Agent 转发、Shell 等）导入源不拥有，始终保留。
func applySSHImportOnOverwrite(cfg *asset_entity.SSHConfig, p *sshImportPayload, importedRouting bool) {
	cfg.Host = p.Host
	cfg.Port = p.Port
	cfg.Username = p.Username

	if p.EncryptedPassword != "" || len(p.PrivateKeys) > 0 {
		cfg.AuthType = p.AuthType
		cfg.CredentialID = 0
		cfg.AgentSourceID = 0
		cfg.AgentKeyFingerprint = ""
		if p.EncryptedPassword != "" {
			cfg.Password = p.EncryptedPassword
		}
		if len(p.PrivateKeys) > 0 {
			cfg.PrivateKeys = append([]string(nil), p.PrivateKeys...)
		}
		if p.EncryptedPassphrase != "" {
			cfg.PrivateKeyPassphrase = p.EncryptedPassphrase
		}
	}

	if importedRouting {
		cfg.JumpHostID = 0
		cfg.Proxy = nil
		if p.Proxy != nil {
			proxyCopy := *p.Proxy
			cfg.Proxy = &proxyCopy
		}
		cfg.ProxyChain = nil
	}
}

func findAssetIDByName(assets []*asset_entity.Asset, name string) int64 {
	for _, a := range assets {
		if a.Name == name {
			return a.ID
		}
	}
	return 0
}
