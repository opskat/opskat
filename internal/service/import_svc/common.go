package import_svc

import (
	"context"
	"fmt"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/service/asset_svc"
	"github.com/opskat/opskat/internal/service/credential_svc"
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

// sshImportTarget 实现 SSH 资产的共享导入目标逻辑（去重、加密、新建、非破坏性合并、跳板机回填）
type sshImportTarget struct{}

var defaultSSHTarget importTarget = sshImportTarget{}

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
	oldCfg, err := existing.GetSSHConfig()
	if err != nil {
		return fmt.Errorf("读取已有配置失败: %w", err)
	}
	newCfg := buildSSHConfigFromPayload(p)
	mergeSSHConfigOnOverwrite(oldCfg, newCfg)

	existing.Name = name
	if groupID != 0 {
		existing.GroupID = groupID
	}
	if err := existing.SetSSHConfig(newCfg); err != nil {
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
) []int64 {
	var updatedIDs []int64
	for _, ref := range refs {
		jumpAssetID, ok := refNameToID[ref.jumpHostRef]
		if !ok {
			jumpAssetID = findAssetIDByName(existingAll, ref.jumpHostRef)
		}
		if jumpAssetID == 0 || jumpAssetID == ref.assetID {
			continue
		}
		asset := writtenAssets[ref.assetID]
		if asset == nil {
			var err error
			asset, err = asset_svc.Asset().Get(ctx, ref.assetID)
			if err != nil || asset == nil {
				continue
			}
		}
		sshCfg, err := asset.GetSSHConfig()
		if err != nil {
			continue
		}
		sshCfg.JumpHostID = jumpAssetID
		if err := asset.SetSSHConfig(sshCfg); err != nil {
			continue
		}
		if err := asset_svc.Asset().UpdateWithinTransaction(ctx, asset); err != nil {
			logger.Ctx(ctx).Warn("update asset jump host after import",
				zap.Int64("assetID", asset.ID),
				zap.Int64("jumpHostID", jumpAssetID),
				zap.Error(err))
			continue
		}
		if ref.wasExisting {
			updatedIDs = append(updatedIDs, asset.ID)
		}
	}
	return updatedIDs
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

// existingSSHAssetMap 加载并按去重键索引已有 SSH 资产
func existingSSHAssetMap(ctx context.Context) (map[string]*asset_entity.Asset, error) {
	assets, err := listSSHAssets(ctx)
	if err != nil {
		return nil, err
	}
	return buildSSHAssetMap(assets), nil
}

// mergeSSHConfigOnOverwrite 覆盖导入时非破坏性地合并已有 SSH 配置与新导入配置。
//
// 规则：
//   - 认证材料：当新导入完全不含任何认证材料（密码/凭证/密钥/Agent）时，完整保留旧资产的
//     认证方式、统一凭证、内联密码、密钥与 Agent 认证配置；当新导入自带认证材料时，以新
//     认证方式为准，不复活旧 CredentialID / Agent 认证字段（遵守 validateSSHAgentContract
//     且避免旧凭证遮蔽新导入凭据），在非 Agent 模式下仍补齐缺失的密码/密钥/passphrase。
//   - OpsKat 高级配置：JumpHostID、Proxy、ProxyChain、AgentForwarding、AgentForwardSourceID、
//     KeepAliveIntervalSeconds、RestoreCwdOnReconnect、StartupCommand、Shell 均按「仅当新配置
//     未提供时保留旧值」策略保留，绝不静默擦除用户在 OpsKat 中维护的高级设置。
func mergeSSHConfigOnOverwrite(oldCfg, newCfg *asset_entity.SSHConfig) {
	if oldCfg == nil || newCfg == nil {
		return
	}

	newHasAuthMaterial := newCfg.Password != "" ||
		newCfg.CredentialID != 0 ||
		len(newCfg.PrivateKeys) > 0 ||
		newCfg.AgentSourceID != 0

	if !newHasAuthMaterial {
		newCfg.AuthType = oldCfg.AuthType
		newCfg.CredentialID = oldCfg.CredentialID
		newCfg.Password = oldCfg.Password
		if len(oldCfg.PrivateKeys) > 0 {
			newCfg.PrivateKeys = append([]string(nil), oldCfg.PrivateKeys...)
		}
		newCfg.PrivateKeyPassphrase = oldCfg.PrivateKeyPassphrase
		newCfg.AgentSourceID = oldCfg.AgentSourceID
		newCfg.AgentKeyFingerprint = oldCfg.AgentKeyFingerprint
	} else if newCfg.AuthType != asset_entity.AuthTypeAgent {
		if newCfg.Password == "" {
			newCfg.Password = oldCfg.Password
		}
		if newCfg.PrivateKeyPassphrase == "" {
			newCfg.PrivateKeyPassphrase = oldCfg.PrivateKeyPassphrase
		}
		if len(newCfg.PrivateKeys) == 0 && len(oldCfg.PrivateKeys) > 0 {
			newCfg.PrivateKeys = append([]string(nil), oldCfg.PrivateKeys...)
		}
	}

	if newCfg.JumpHostID == 0 {
		newCfg.JumpHostID = oldCfg.JumpHostID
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
	if newCfg.KeepAliveIntervalSeconds == 0 {
		newCfg.KeepAliveIntervalSeconds = oldCfg.KeepAliveIntervalSeconds
	}
	if !newCfg.RestoreCwdOnReconnect {
		newCfg.RestoreCwdOnReconnect = oldCfg.RestoreCwdOnReconnect
	}
	if newCfg.StartupCommand == "" {
		newCfg.StartupCommand = oldCfg.StartupCommand
	}
	if !newCfg.AgentForwarding && oldCfg.AgentForwarding {
		newCfg.AgentForwarding = true
		if newCfg.AgentForwardSourceID == 0 {
			newCfg.AgentForwardSourceID = oldCfg.AgentForwardSourceID
		}
	}
	if newCfg.Shell == "" {
		newCfg.Shell = oldCfg.Shell
	}
}

// preserveSSHSecretsOnOverwrite 兼容内部调用与既有测试名称，委托给 mergeSSHConfigOnOverwrite。
func preserveSSHSecretsOnOverwrite(oldCfg, newCfg *asset_entity.SSHConfig) {
	mergeSSHConfigOnOverwrite(oldCfg, newCfg)
}

// encryptPassword 使用 credential_svc 加密密码
func encryptPassword(password string) (string, error) {
	svc := credential_svc.Default()
	if svc == nil {
		return "", fmt.Errorf("凭据加密服务未初始化")
	}
	return svc.Encrypt(password)
}

func findAssetIDByName(assets []*asset_entity.Asset, name string) int64 {
	for _, a := range assets {
		if a.Name == name {
			return a.ID
		}
	}
	return 0
}
