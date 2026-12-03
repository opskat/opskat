package backup_svc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"

	"github.com/cago-frame/cago/database/db"
	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/ai/policy"
	"github.com/opskat/opskat/internal/assetconn"
	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
	"github.com/opskat/opskat/internal/model/entity/forward_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/model/entity/policy_group_entity"
	"github.com/opskat/opskat/internal/model/entity/ssh_agent_source_entity"
	"github.com/opskat/opskat/internal/service/custom_type_svc"
	"github.com/opskat/opskat/internal/sshagent"
	"github.com/opskat/opskat/pkg/extension"
)

// Import 导入备份数据（不原地修改入参 data）。
func Import(ctx context.Context, input *BackupData, opts *ImportOptions, crypto CredentialCrypto) (*ImportResult, error) {
	if input == nil {
		return nil, errors.New("备份数据为空")
	}
	data := cloneBackupData(input)
	result := &ImportResult{}
	isReplace := opts.Mode != "merge"
	importInlineSecrets := data.IncludesCredentials && opts.ImportCredentials

	// Agent 预检在写入前执行：重复来源 ID、缺失来源引用和畸形 Agent 字段
	// 都在任何写入（含 replace 模式的清空）之前拒绝。
	if opts.ImportAssets {
		if err := precheckAgentSources(data); err != nil {
			return nil, err
		}
	}

	var replacedAssetIDs []int64
	var invalidatedAssetIDs []int64

	err := db.Ctx(ctx).Transaction(func(tx *gorm.DB) error {
		// 1. 策略组
		pgIDMap := make(map[int64]int64)
		if opts.ImportPolicyGroups {
			if isReplace {
				if err := tx.Exec("DELETE FROM policy_groups").Error; err != nil {
					return fmt.Errorf("清除策略组失败: %w", err)
				}
			}
			for _, pg := range data.PolicyGroups {
				oldID := pg.ID
				pg.ID = 0
				if err := tx.Create(pg).Error; err != nil {
					return fmt.Errorf("创建策略组 %s 失败: %w", pg.Name, err)
				}
				pgIDMap[oldID] = pg.ID
				result.PolicyGroupsImported++
			}
		}

		// 2. SSH Agent 来源（先建来源，再建 Agent 认证资产）
		agentSourceIDMap := make(map[int64]int64)
		if opts.ImportAssets {
			if isReplace && (len(data.Assets) > 0 || len(data.AgentSources) > 0) {
				if err := tx.Exec("DELETE FROM ssh_agent_sources").Error; err != nil {
					return fmt.Errorf("清除 SSH Agent 来源失败: %w", err)
				}
			}
			for _, src := range data.AgentSources {
				oldID := src.ID
				src.ID = 0
				if err := tx.Create(src).Error; err != nil {
					return fmt.Errorf("创建 SSH Agent 来源 %s 失败: %w", src.Name, err)
				}
				agentSourceIDMap[oldID] = src.ID
				result.AgentSourcesImported++
			}
		}

		// 3. 凭据
		credIDMap := make(map[int64]int64)
		if opts.ImportCredentials {
			if isReplace {
				if err := tx.Exec("DELETE FROM credentials").Error; err != nil {
					return fmt.Errorf("清除凭据失败: %w", err)
				}
			}
			if len(data.Credentials) > 0 {
				if crypto == nil {
					return errors.New("导入凭据失败: 缺少加密服务")
				}
				for _, bc := range data.Credentials {
					oldID := bc.ID
					cred := bc.Credential
					cred.ID = 0
					if bc.PlainPassword != "" {
						encrypted, err := crypto.Encrypt(bc.PlainPassword)
						if err != nil {
							return fmt.Errorf("加密密码失败: %w", err)
						}
						cred.Password = encrypted
					}
					if bc.PlainPrivateKey != "" {
						encrypted, err := crypto.Encrypt(bc.PlainPrivateKey)
						if err != nil {
							return fmt.Errorf("加密私钥失败: %w", err)
						}
						cred.PrivateKey = encrypted
					}
					if bc.PlainPassphrase != "" {
						encrypted, err := crypto.Encrypt(bc.PlainPassphrase)
						if err != nil {
							return fmt.Errorf("加密 passphrase 失败: %w", err)
						}
						cred.Passphrase = encrypted
					}
					if err := tx.Create(&cred).Error; err != nil {
						return fmt.Errorf("创建凭据 %s 失败: %w", cred.Name, err)
					}
					credIDMap[oldID] = cred.ID
					result.CredentialsImported++
				}
			}
		}

		// 4. 自定义类型。以标识（slug）而非自增 ID 跨库引用（Design decision 13），
		// 不需要像其他实体那样维护 ID 重映射表：replace 模式用备份替换本地类型，但不删
		// 导入后仍留在本地的活跃资产（status = 1）在用的类型（Design decision 14：不出现
		// 没有类型的孤儿资产）——备份里有资产时本地资产全被替换，类型随之全部清掉；备份里
		// 没有资产时本地活跃资产都留下，它们在用的类型保留本地版本。
		localTypesBySlug := make(map[string]*custom_type_entity.CustomType)
		if opts.ImportAssets {
			localAssetsSurvive := !isReplace || len(data.Assets) == 0
			if isReplace {
				var wipe *gorm.DB
				if localAssetsSurvive {
					wipe = tx.Exec(`DELETE FROM custom_types WHERE slug NOT IN (
						SELECT json_extract(config, '$.custom_type') FROM assets WHERE type = ? AND status = ? AND json_extract(config, '$.custom_type') IS NOT NULL)`,
						asset_entity.AssetTypeGeneric, asset_entity.StatusActive)
				} else {
					wipe = tx.Exec("DELETE FROM custom_types")
				}
				if err := wipe.Error; err != nil {
					return fmt.Errorf("清除自定义类型失败: %w", err)
				}
			}
			for _, ct := range data.CustomTypes {
				if err := ct.Validate(); err != nil {
					return fmt.Errorf("%s: %w", policy.PolicyFmt(ctx,
						"custom type %s in the backup is invalid", "备份中的自定义类型 %s 无效", ct.Slug), err)
				}
				if localAssetsSurvive {
					var existing custom_type_entity.CustomType
					err := tx.Where("slug = ?", ct.Slug).First(&existing).Error
					switch {
					case err == nil:
						localTypesBySlug[ct.Slug] = &existing
						continue // 标识已存在（合并模式，或替换模式下本地资产在用）：保留本地版本
					case !errors.Is(err, gorm.ErrRecordNotFound):
						return fmt.Errorf("检查自定义类型 %s 是否存在失败: %w", ct.Slug, err)
					}
				}
				reserved, taken, err := custom_type_svc.CustomType().ReservedSlug(ct.Slug)
				if err != nil {
					return fmt.Errorf("检查自定义类型 %s 的标识是否可用失败: %w", ct.Slug, err)
				}
				if taken {
					if reserved.Extension != "" {
						return errors.New(policy.PolicyFmt(ctx,
							"custom type %s in the backup has the same identifier as an asset type of extension %s; uninstall that extension, or rename the type on the source machine and export again",
							"备份中的自定义类型 %s 的标识与扩展 %s 声明的资产类型重名；请先卸载该扩展，或在来源机器上换一个标识后重新导出",
							ct.Slug, reserved.Extension))
					}
					return errors.New(policy.PolicyFmt(ctx,
						"custom type %s in the backup has the same identifier as a built-in asset type; rename the type on the source machine and export again",
						"备份中的自定义类型 %s 的标识与内置类型重名；请在来源机器上换一个标识后重新导出", ct.Slug))
				}
				newCT := *ct
				newCT.ID = 0
				if err := tx.Create(&newCT).Error; err != nil {
					return fmt.Errorf("创建自定义类型 %s 失败: %w", ct.Slug, err)
				}
				result.CustomTypesImported++
			}
		}
		customTypesBySlug := make(map[string]*custom_type_entity.CustomType, len(data.CustomTypes))
		for _, ct := range data.CustomTypes {
			customTypesBySlug[ct.Slug] = ct
		}

		// 5. 分组
		groupIDMap := make(map[int64]int64)
		var pgRefs policyGroupRefResolver
		if opts.ImportAssets {
			resolver, err := newPolicyGroupRefResolver(ctx, tx, data.PolicyGroups, pgIDMap)
			if err != nil {
				return err
			}
			pgRefs = resolver
			if isReplace && (len(data.Assets) > 0 || len(data.Groups) > 0) {
				if err := tx.Exec("DELETE FROM groups").Error; err != nil {
					return fmt.Errorf("清除分组失败: %w", err)
				}
			}
			sortedGroups := sortGroups(data.Groups)
			for _, g := range sortedGroups {
				oldID := g.ID
				g.ID = 0
				if g.ParentID > 0 {
					if newID, ok := groupIDMap[g.ParentID]; ok {
						g.ParentID = newID
					} else {
						g.ParentID = 0
					}
				}
				RemapGroupPolicyGroupIDs(g, pgRefs.resolve)
				if err := tx.Create(g).Error; err != nil {
					return fmt.Errorf("创建分组 %s 失败: %w", g.Name, err)
				}
				groupIDMap[oldID] = g.ID
				result.GroupsImported++
			}
		}

		// 6. 资产
		assetIDMap := make(map[int64]int64)
		if opts.ImportAssets && len(data.Assets) > 0 {
			if isReplace {
				if err := tx.Model(&asset_entity.Asset{}).
					Where("status = ?", asset_entity.StatusActive).
					Pluck("id", &replacedAssetIDs).Error; err != nil {
					return fmt.Errorf("查询待替换资产失败: %w", err)
				}
				if err := tx.Exec("DELETE FROM assets").Error; err != nil {
					return fmt.Errorf("清除资产失败: %w", err)
				}
			}

			for _, a := range data.Assets {
				oldID := a.ID
				a.ID = 0
				if a.GroupID > 0 {
					if newID, ok := groupIDMap[a.GroupID]; ok {
						a.GroupID = newID
					} else {
						a.GroupID = 0
					}
				}
				remapAssetPolicyGroupIDs(a, pgRefs.resolve)
				if err := remapSSHAgentSourceRefs(a, agentSourceIDMap); err != nil {
					return fmt.Errorf("重映射资产 %s 的 SSH Agent 来源失败: %w", a.Name, err)
				}
				if err := prepareAssetSecretsAndCredsForImport(
					ctx, a, importInlineSecrets, opts.ImportCredentials,
					credIDMap, customTypesBySlug, localTypesBySlug, crypto,
				); err != nil {
					return err
				}

				if err := tx.Create(a).Error; err != nil {
					return fmt.Errorf("创建资产 %s 失败: %w", a.Name, err)
				}
				assetIDMap[oldID] = a.ID
				result.AssetsImported++
			}

			// 回填所有资产的跳板机、SSH 隧道与代理链 SSH 引用（映射不到时显式清零）
			for _, a := range data.Assets {
				if remapAssetSSHRefs(ctx, a, assetIDMap) {
					if err := tx.Save(a).Error; err != nil {
						return fmt.Errorf("更新资产引用失败: %w", err)
					}
				}
			}
		}

		// 7. 端口转发
		if opts.ImportForwards {
			if isReplace {
				if len(replacedAssetIDs) == 0 {
					var fwdAssetIDs []int64
					if err := tx.Model(&forward_entity.ForwardConfig{}).Distinct("asset_id").Pluck("asset_id", &fwdAssetIDs).Error; err != nil {
						return fmt.Errorf("查询待失效端口转发资产失败: %w", err)
					}
					invalidatedAssetIDs = append(invalidatedAssetIDs, fwdAssetIDs...)
				}
				if err := tx.Exec("DELETE FROM forward_rules").Error; err != nil {
					return fmt.Errorf("清除转发规则失败: %w", err)
				}
				if err := tx.Exec("DELETE FROM forward_configs").Error; err != nil {
					return fmt.Errorf("清除转发配置失败: %w", err)
				}
			}
			for _, bf := range data.Forwards {
				newAssetID, ok := assetIDMap[bf.AssetID]
				if !ok {
					continue
				}
				config := bf.ForwardConfig
				config.ID = 0
				config.AssetID = newAssetID
				if err := tx.Create(&config).Error; err != nil {
					return fmt.Errorf("创建转发配置 %s 失败: %w", config.Name, err)
				}
				for _, rule := range bf.Rules {
					rule.ID = 0
					rule.ConfigID = config.ID
					if err := tx.Create(rule).Error; err != nil {
						return fmt.Errorf("创建转发规则失败: %w", err)
					}
				}
				result.ForwardsImported++
			}
		}

		// 若替换了凭据但未替换资产，现有活跃资产可能缓存了旧凭据，提交后失效连接池。
		if isReplace && opts.ImportCredentials && len(replacedAssetIDs) == 0 {
			var activeIDs []int64
			if err := tx.Model(&asset_entity.Asset{}).Where("status = ?", asset_entity.StatusActive).Pluck("id", &activeIDs).Error; err != nil {
				return fmt.Errorf("查询待失效资产失败: %w", err)
			}
			invalidatedAssetIDs = append(invalidatedAssetIDs, activeIDs...)
		}

		return nil
	})
	if err != nil {
		return nil, err
	}

	// 事务提交后清理被替换资产的运行中会话与连接池
	closedSet := make(map[int64]bool, len(replacedAssetIDs))
	for _, id := range replacedAssetIDs {
		if id <= 0 || closedSet[id] {
			continue
		}
		closedSet[id] = true
		assetconn.CloseAsset(ctx, id)
	}
	invalidatedSet := make(map[int64]bool, len(invalidatedAssetIDs))
	for _, id := range invalidatedAssetIDs {
		if id <= 0 || closedSet[id] || invalidatedSet[id] {
			continue
		}
		invalidatedSet[id] = true
		assetconn.InvalidateAsset(ctx, id)
	}

	// 8. 客户端设置透传
	if opts.ImportShortcuts && len(data.Shortcuts) > 0 {
		result.Shortcuts = string(data.Shortcuts)
	}
	if opts.ImportThemes && len(data.CustomThemes) > 0 {
		result.CustomThemes = string(data.CustomThemes)
	}

	return result, nil
}

func remapSSHAgentSourceRefs(a *asset_entity.Asset, agentSourceIDMap map[int64]int64) error {
	if !a.IsSSH() || a.Config == "" {
		return nil
	}
	cfg, err := a.GetSSHConfig()
	if err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient import
	}
	changed := false
	if cfg.AuthType == asset_entity.AuthTypeAgent && cfg.AgentSourceID > 0 {
		next := agentSourceIDMap[cfg.AgentSourceID]
		if cfg.AgentSourceID != next {
			cfg.AgentSourceID = next
			changed = true
		}
	}
	if cfg.AgentForwarding && cfg.AgentForwardSourceID > 0 {
		next := agentSourceIDMap[cfg.AgentForwardSourceID]
		if cfg.AgentForwardSourceID != next {
			cfg.AgentForwardSourceID = next
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return a.SetSSHConfig(cfg)
}

// prepareAssetSecretsAndCredsForImport handles credential ID remapping/zeroing and secret
// stripping or re-encryption via BackupCodec. Any encryption failure returns an error so
// plaintext is never written into SQLite.
func prepareAssetSecretsAndCredsForImport(
	ctx context.Context,
	a *asset_entity.Asset,
	importInlineSecrets bool,
	importCredentials bool,
	credIDMap map[int64]int64,
	customTypesBySlug map[string]*custom_type_entity.CustomType,
	localTypesBySlug map[string]*custom_type_entity.CustomType,
	crypto CredentialCrypto,
) error {
	if a == nil || a.Config == "" {
		return nil
	}

	lookupBackupCT := func(slug string) (*custom_type_entity.CustomType, error) {
		return customTypesBySlug[slug], nil
	}
	encryptFn := func(field, plain string) (string, error) {
		if crypto == nil {
			return "", fmt.Errorf("重新加密资产 %s 的密钥字段 %s 失败: 缺少加密服务", a.Name, field)
		}
		encrypted, err := crypto.Encrypt(plain)
		if err != nil {
			return "", fmt.Errorf("重新加密资产 %s 的密钥字段 %s 失败: %w", a.Name, field, err)
		}
		return encrypted, nil
	}
	stripFn := func(string, string) (string, error) { return "", nil }
	remapCredFn := func(oldID int64) int64 {
		if !importCredentials || oldID <= 0 {
			return 0
		}
		if newID, ok := credIDMap[oldID]; ok {
			return newID
		}
		return 0
	}

	// Generic asset bound to a surviving local custom type whose field schema may differ
	// from the backup's custom type definition.
	if a.IsGeneric() {
		if cfg, err := a.GetGenericConfig(); err == nil {
			if localCT, hasLocal := localTypesBySlug[cfg.CustomType]; hasLocal {
				if !importInlineSecrets {
					if err := visitAssetSecrets(ctx, a, assettype.BackupCodecOptions{
						Strip: true, CustomType: lookupBackupCT,
					}, stripFn); err != nil {
						return err
					}
				}
				if err := reconcileGenericValuesToLocalType(a, localCT); err != nil {
					return err
				}
				if err := visitAssetCredentialRefs(a, remapCredFn); err != nil {
					return err
				}
				lookupLocalCT := func(slug string) (*custom_type_entity.CustomType, error) {
					if slug == cfg.CustomType {
						return localCT, nil
					}
					return nil, nil
				}
				return visitAssetSecrets(ctx, a, assettype.BackupCodecOptions{CustomType: lookupLocalCT}, encryptFn)
			}
		}
	}

	if err := visitAssetCredentialRefs(a, remapCredFn); err != nil {
		return err
	}
	if importInlineSecrets {
		return visitAssetSecrets(ctx, a, assettype.BackupCodecOptions{CustomType: lookupBackupCT}, encryptFn)
	}
	return visitAssetSecrets(ctx, a, assettype.BackupCodecOptions{Strip: true, CustomType: lookupBackupCT}, stripFn)
}

// reconcileGenericValuesToLocalType aligns a generic asset's values to the surviving
// local custom type: drops removed fields and drops credential refs on non-secret fields.
func reconcileGenericValuesToLocalType(a *asset_entity.Asset, localCT *custom_type_entity.CustomType) error {
	cfg, err := a.GetGenericConfig()
	if err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient import
	}
	changed := false
	for name, v := range cfg.Values {
		f, ok := localCT.FieldByName(name)
		if !ok {
			delete(cfg.Values, name)
			changed = true
			continue
		}
		if v.CredentialID > 0 && !f.Secret {
			delete(cfg.Values, name)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return a.SetGenericConfig(cfg)
}

func cloneBackupData(src *BackupData) *BackupData {
	if src == nil {
		return nil
	}
	out := &BackupData{
		Version:             src.Version,
		ExportedAt:          src.ExportedAt,
		IncludesCredentials: src.IncludesCredentials,
	}
	if src.Shortcuts != nil {
		out.Shortcuts = append(json.RawMessage(nil), src.Shortcuts...)
	}
	if src.CustomThemes != nil {
		out.CustomThemes = append(json.RawMessage(nil), src.CustomThemes...)
	}
	if src.Groups != nil {
		out.Groups = make([]*group_entity.Group, len(src.Groups))
		for i, g := range src.Groups {
			if g != nil {
				cp := *g
				out.Groups[i] = &cp
			}
		}
	}
	if src.Assets != nil {
		out.Assets = make([]*asset_entity.Asset, len(src.Assets))
		for i, a := range src.Assets {
			if a != nil {
				cp := *a
				out.Assets[i] = &cp
			}
		}
	}
	if src.Credentials != nil {
		out.Credentials = make([]*BackupCredential, len(src.Credentials))
		for i, c := range src.Credentials {
			if c != nil {
				cp := *c
				out.Credentials[i] = &cp
			}
		}
	}
	if src.AgentSources != nil {
		out.AgentSources = make([]*ssh_agent_source_entity.SSHAgentSource, len(src.AgentSources))
		for i, s := range src.AgentSources {
			if s != nil {
				cp := *s
				out.AgentSources[i] = &cp
			}
		}
	}
	if src.PolicyGroups != nil {
		out.PolicyGroups = make([]*policy_group_entity.PolicyGroup, len(src.PolicyGroups))
		for i, pg := range src.PolicyGroups {
			if pg != nil {
				cp := *pg
				out.PolicyGroups[i] = &cp
			}
		}
	}
	if src.Forwards != nil {
		out.Forwards = make([]*BackupForward, len(src.Forwards))
		for i, bf := range src.Forwards {
			if bf != nil {
				cp := *bf
				if bf.Rules != nil {
					cp.Rules = make([]*forward_entity.ForwardRule, len(bf.Rules))
					for j, r := range bf.Rules {
						if r != nil {
							rcp := *r
							cp.Rules[j] = &rcp
						}
					}
				}
				out.Forwards[i] = &cp
			}
		}
	}
	if src.CustomTypes != nil {
		out.CustomTypes = make([]*custom_type_entity.CustomType, len(src.CustomTypes))
		for i, ct := range src.CustomTypes {
			if ct != nil {
				cp := *ct
				out.CustomTypes[i] = &cp
			}
		}
	}
	return out
}

// precheckAgentSources 在写入前拒绝来源/资产中的 Agent 引用问题：
//   - 重复来源 ID；
//   - 结构非法的来源端点（畸形 Agent 字段；平台不兼容但结构合法的来源保留为 unsupported）；
//   - Agent 认证 SSH 资产引用了备份中不存在的来源；
//   - Agent 认证 SSH 资产的 Agent 契约畸形（指纹非法、非 Agent 认证携带来源字段等）。
//
// 只校验备份数据本身，不触碰数据库；任一项失败即整体拒绝导入。
func precheckAgentSources(data *BackupData) error {
	seen := make(map[int64]bool, len(data.AgentSources))
	for _, src := range data.AgentSources {
		if seen[src.ID] {
			return fmt.Errorf("备份包含重复的 Agent 来源 ID: %d", src.ID)
		}
		seen[src.ID] = true
		s := sshagent.Source{Type: sshagent.EndpointType(src.EndpointType), Value: src.Endpoint}
		if err := s.Validate(); err != nil {
			return fmt.Errorf("来源 %s 字段畸形: %w", src.Name, err)
		}
	}
	for _, a := range data.Assets {
		if !a.IsSSH() || a.Config == "" {
			continue
		}
		cfg, err := a.GetSSHConfig()
		if err != nil {
			// 无法解析的配置保持既有宽松导入行为，不做 Agent 预检
			continue
		}
		if cfg.AuthType != asset_entity.AuthTypeAgent && cfg.AgentSourceID == 0 && cfg.AgentKeyFingerprint == "" &&
			!cfg.AgentForwarding && cfg.AgentForwardSourceID == 0 {
			continue
		}
		if cfg.AuthType == asset_entity.AuthTypeAgent && cfg.AgentSourceID > 0 && !seen[cfg.AgentSourceID] {
			return fmt.Errorf("资产 %s 引用的 Agent 来源 %d 不在备份中", a.Name, cfg.AgentSourceID)
		}
		if cfg.AgentForwarding && cfg.AgentForwardSourceID > 0 && !seen[cfg.AgentForwardSourceID] {
			return fmt.Errorf("资产 %s 引用的 Agent 转发来源 %d 不在备份中", a.Name, cfg.AgentForwardSourceID)
		}
		if err := a.Validate(); err != nil {
			return fmt.Errorf("资产 %s 的 Agent 字段畸形: %w", a.Name, err)
		}
	}
	return nil
}

// --- 导入辅助函数 ---

// PolicyGroupRefResolver 把备份中的用户自定义策略组 ID 解析为落库时引用的 ID；ok=false 时移除该引用。
type PolicyGroupRefResolver func(oldID int64) (newID int64, ok bool)

// RemapGroupPolicyGroupIDs 回填分组全部 9 个策略列的 Groups 引用，移除 resolve 解析不到的用户自定义 ID。
func RemapGroupPolicyGroupIDs(g *group_entity.Group, resolve PolicyGroupRefResolver) {
	g.CmdPolicy = remapPolicyGroupRefs(g.CmdPolicy, resolve)
	g.QryPolicy = remapPolicyGroupRefs(g.QryPolicy, resolve)
	g.RdsPolicy = remapPolicyGroupRefs(g.RdsPolicy, resolve)
	g.MgoPolicy = remapPolicyGroupRefs(g.MgoPolicy, resolve)
	g.KfkPolicy = remapPolicyGroupRefs(g.KfkPolicy, resolve)
	g.K8sPol = remapPolicyGroupRefs(g.K8sPol, resolve)
	g.EtdPolicy = remapPolicyGroupRefs(g.EtdPolicy, resolve)
	g.OssPolicy = remapPolicyGroupRefs(g.OssPolicy, resolve)
	g.ExtPolicy = remapExtPolicyGroupRefs(g.ExtPolicy, resolve)
}

// remapAssetPolicyGroupIDs 回填资产中策略的 Groups 引用
func remapAssetPolicyGroupIDs(a *asset_entity.Asset, resolve PolicyGroupRefResolver) {
	a.CmdPolicy = remapPolicyGroupRefs(a.CmdPolicy, resolve)
}

// policyGroupRefResolver 解析备份中的策略组引用：
//   - 本次导入新建的策略组 → 新 ID；
//   - 备份带着该组定义但没有导入（未勾选导入策略组）→ 本地导入前就存在、名称与类型相同的组；
//   - 备份不带定义 → 本地导入前就存在的同 ID 组（旧版行为：同机恢复时引用继续生效）；
//   - 都不满足 → 移除并记录日志：引用指向不存在的组本就不生效，留下只会和以后新建的组串号。
type policyGroupRefResolver struct {
	ctx        context.Context
	imported   map[int64]int64
	backupDefs map[int64]*policy_group_entity.PolicyGroup
	local      []*policy_group_entity.PolicyGroup
}

func newPolicyGroupRefResolver(ctx context.Context, tx *gorm.DB, backupDefs []*policy_group_entity.PolicyGroup, imported map[int64]int64) (policyGroupRefResolver, error) {
	var all []*policy_group_entity.PolicyGroup
	if err := tx.Order("id").Find(&all).Error; err != nil {
		return policyGroupRefResolver{}, fmt.Errorf("查询本地策略组失败: %w", err)
	}
	created := make(map[int64]bool, len(imported))
	for _, id := range imported {
		created[id] = true
	}
	r := policyGroupRefResolver{
		ctx:        ctx,
		imported:   imported,
		backupDefs: make(map[int64]*policy_group_entity.PolicyGroup, len(backupDefs)),
	}
	for _, pg := range all {
		if !created[pg.ID] {
			r.local = append(r.local, pg)
		}
	}
	for _, pg := range backupDefs {
		r.backupDefs[pg.ID] = pg
	}
	return r, nil
}

func (r policyGroupRefResolver) resolve(oldID int64) (int64, bool) {
	if newID, ok := r.imported[oldID]; ok {
		return newID, true
	}
	def, hasDef := r.backupDefs[oldID]
	matches := func(pg *policy_group_entity.PolicyGroup) bool {
		return !hasDef || (pg.Name == def.Name && pg.PolicyType == def.PolicyType)
	}
	for _, pg := range r.local {
		if pg.ID == oldID && matches(pg) {
			return pg.ID, true
		}
	}
	if hasDef {
		for _, pg := range r.local {
			if matches(pg) {
				return pg.ID, true
			}
		}
	}
	logger.Ctx(r.ctx).Warn("unresolved policy group ref removed on import", zap.Int64("oldPolicyGroupID", oldID))
	return 0, false
}

// configSSHRefKeys 是资产 Config JSON 顶层存放单条 SSH 资产 ID 引用的键。
var configSSHRefKeys = []string{
	"jump_host_id",
	"ssh_asset_id",
	"file_ssh_asset_id",
}

// collectAssetSSHRefIDs 收集单个资产在 SSHTunnelID 列、Config 顶层单跳字段、
// proxy_chain 与扩展宿主连接配置（__opskat_connection.proxyChain）中引用的全部 SSH 资产 ID。
func collectAssetSSHRefIDs(a *asset_entity.Asset) []int64 {
	var ids []int64
	if a.SSHTunnelID > 0 {
		ids = append(ids, a.SSHTunnelID)
	}
	if a.Config == "" {
		return ids
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(a.Config), &raw); err != nil {
		return ids
	}
	for _, key := range configSSHRefKeys {
		if valRaw, ok := raw[key]; ok {
			var refID int64
			if err := json.Unmarshal(valRaw, &refID); err == nil && refID > 0 {
				ids = append(ids, refID)
			}
		}
	}
	if chainRaw, ok := raw["proxy_chain"]; ok {
		ids = append(ids, collectProxyChainSSHRefIDs(chainRaw)...)
	}
	if extRaw, ok := raw[extension.HostConnectionConfigKey]; ok {
		var extConn map[string]json.RawMessage
		if err := json.Unmarshal(extRaw, &extConn); err == nil {
			if chainRaw, hasChain := extConn["proxyChain"]; hasChain {
				ids = append(ids, collectProxyChainSSHRefIDs(chainRaw)...)
			}
		}
	}
	return ids
}

func collectProxyChainSSHRefIDs(chainRaw json.RawMessage) []int64 {
	var chain asset_entity.ProxyChainConfig
	if err := json.Unmarshal(chainRaw, &chain); err != nil {
		return nil
	}
	return assettype.ProxyChainSSHAssetIDs(&chain)
}

// remapAssetSSHRefs 将资产的 SSHTunnelID 列及 Config 中的 SSH 资产引用重映射到新 ID；
// 无法映射的引用显式清零，避免悬空或串号到目标库中的其它资产。
func remapAssetSSHRefs(ctx context.Context, a *asset_entity.Asset, assetIDMap map[int64]int64) bool {
	changed := false
	if a.SSHTunnelID > 0 {
		oldRefID := a.SSHTunnelID
		newRefID, ok := assetIDMap[oldRefID]
		if !ok {
			logger.Ctx(ctx).Warn("unmapped ssh_tunnel_id cleared on import",
				zap.String("asset", a.Name), zap.Int64("oldTunnelID", oldRefID))
			newRefID = 0
		}
		if a.SSHTunnelID != newRefID {
			a.SSHTunnelID = newRefID
			changed = true
		}
	}
	if a.Config != "" {
		if newConfig, cfgChanged := remapConfigSSHRefs(ctx, a.Name, a.Config, assetIDMap); cfgChanged {
			a.Config = newConfig
			changed = true
		}
	}
	return changed
}

func remapConfigSSHRefs(ctx context.Context, assetName, configJSON string, assetIDMap map[int64]int64) (string, bool) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(configJSON), &raw); err != nil {
		return configJSON, false
	}
	changed := false
	for _, key := range configSSHRefKeys {
		valRaw, ok := raw[key]
		if !ok {
			continue
		}
		var oldRefID int64
		if err := json.Unmarshal(valRaw, &oldRefID); err != nil || oldRefID <= 0 {
			continue
		}
		if newRefID, mapped := assetIDMap[oldRefID]; mapped {
			if newRefID != oldRefID {
				if encoded, err := json.Marshal(newRefID); err == nil {
					raw[key] = encoded
					changed = true
				}
			}
		} else {
			logger.Ctx(ctx).Warn("unmapped ssh ref cleared on import",
				zap.String("asset", assetName), zap.String("field", key), zap.Int64("oldRefID", oldRefID))
			delete(raw, key)
			changed = true
		}
	}
	if chainRaw, ok := raw["proxy_chain"]; ok {
		if newChainRaw, chainChanged := remapProxyChainSSHRefs(ctx, assetName, chainRaw, assetIDMap); chainChanged {
			if newChainRaw == nil {
				delete(raw, "proxy_chain")
			} else {
				raw["proxy_chain"] = newChainRaw
			}
			changed = true
		}
	}
	if extRaw, ok := raw[extension.HostConnectionConfigKey]; ok {
		var extConn map[string]json.RawMessage
		if err := json.Unmarshal(extRaw, &extConn); err == nil {
			if chainRaw, hasChain := extConn["proxyChain"]; hasChain {
				if newChainRaw, chainChanged := remapProxyChainSSHRefs(ctx, assetName, chainRaw, assetIDMap); chainChanged {
					if newChainRaw == nil {
						delete(extConn, "proxyChain")
					} else {
						extConn["proxyChain"] = newChainRaw
					}
					if len(extConn) == 0 {
						delete(raw, extension.HostConnectionConfigKey)
						changed = true
					} else if newExtRaw, err := json.Marshal(extConn); err == nil {
						raw[extension.HostConnectionConfigKey] = newExtRaw
						changed = true
					}
				}
			}
		}
	}
	if !changed {
		return configJSON, false
	}
	out, err := json.Marshal(raw)
	if err != nil {
		return configJSON, false
	}
	return string(out), true
}

func remapProxyChainSSHRefs(ctx context.Context, assetName string, chainRaw json.RawMessage, assetIDMap map[int64]int64) (json.RawMessage, bool) {
	var chainObj map[string]json.RawMessage
	if err := json.Unmarshal(chainRaw, &chainObj); err != nil {
		return chainRaw, false
	}
	layersRaw, ok := chainObj["layers"]
	if !ok {
		return chainRaw, false
	}
	var layers []map[string]json.RawMessage
	if err := json.Unmarshal(layersRaw, &layers); err != nil {
		return chainRaw, false
	}
	changed := false
	kept := make([]map[string]json.RawMessage, 0, len(layers))
	for _, layer := range layers {
		var layerType string
		if typeRaw, ok := layer["type"]; !ok || json.Unmarshal(typeRaw, &layerType) != nil || layerType != asset_entity.ProxyChainLayerSSH {
			kept = append(kept, layer)
			continue
		}
		sshRaw, ok := layer["ssh_asset_id"]
		if !ok {
			kept = append(kept, layer)
			continue
		}
		var oldRefID int64
		if err := json.Unmarshal(sshRaw, &oldRefID); err != nil || oldRefID <= 0 {
			kept = append(kept, layer)
			continue
		}
		if newRefID, mapped := assetIDMap[oldRefID]; mapped {
			if newRefID != oldRefID {
				if encoded, err := json.Marshal(newRefID); err == nil {
					layer["ssh_asset_id"] = encoded
					changed = true
				}
				var layerID string
				if idRaw, hasID := layer["id"]; hasID && json.Unmarshal(idRaw, &layerID) == nil && layerID == asset_entity.LegacySSHProxyLayerID(oldRefID) {
					if encodedID, err := json.Marshal(asset_entity.LegacySSHProxyLayerID(newRefID)); err == nil {
						layer["id"] = encodedID
					}
				}
			}
			kept = append(kept, layer)
		} else {
			logger.Ctx(ctx).Warn("unmapped proxy_chain ssh layer removed on import",
				zap.String("asset", assetName), zap.Int64("oldRefID", oldRefID))
			changed = true
		}
	}
	if !changed {
		return chainRaw, false
	}
	if len(kept) == 0 {
		return nil, true
	}
	newLayersRaw, err := json.Marshal(kept)
	if err != nil {
		return chainRaw, false
	}
	chainObj["layers"] = newLayersRaw
	newChainRaw, err := json.Marshal(chainObj)
	if err != nil {
		return chainRaw, false
	}
	return newChainRaw, true
}

// remapExtPolicyGroupRefs 重映射扩展策略面 map（{<policyType>: ExtensionPolicy}）中的策略组 ID。
func remapExtPolicyGroupRefs(extPolicyJSON string, resolve PolicyGroupRefResolver) string {
	if extPolicyJSON == "" {
		return extPolicyJSON
	}
	var faces map[string]json.RawMessage
	if err := json.Unmarshal([]byte(extPolicyJSON), &faces); err != nil {
		return extPolicyJSON
	}
	changed := false
	for face, raw := range faces {
		remapped := remapPolicyGroupRefs(string(raw), resolve)
		if remapped != string(raw) {
			faces[face] = json.RawMessage(remapped)
			changed = true
		}
	}
	if !changed {
		return extPolicyJSON
	}
	out, err := json.Marshal(faces)
	if err != nil {
		return extPolicyJSON
	}
	return string(out)
}

// remapPolicyGroupRefs 替换策略 JSON 中的 groups ID 引用：内置/扩展组保留，
// 自定义数字 ID 交给 resolve 解析，解析不到的显式移除以防跨库串号。
func remapPolicyGroupRefs(policyJSON string, resolve PolicyGroupRefResolver) string {
	if policyJSON == "" {
		return policyJSON
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(policyJSON), &raw); err != nil {
		return policyJSON
	}
	groupsRaw, ok := raw["groups"]
	if !ok {
		return policyJSON
	}
	var groups []string
	if err := json.Unmarshal(groupsRaw, &groups); err != nil {
		return policyJSON
	}
	changed := false
	kept := make([]string, 0, len(groups))
	for _, id := range groups {
		if policy_group_entity.IsBuiltinID(id) || policy_group_entity.IsExtensionID(id) {
			kept = append(kept, id)
			continue
		}
		oldID, err := strconv.ParseInt(id, 10, 64)
		if err != nil {
			kept = append(kept, id)
			continue
		}
		if newID, ok := resolve(oldID); ok {
			nextID := strconv.FormatInt(newID, 10)
			if nextID != id {
				changed = true
			}
			kept = append(kept, nextID)
		} else {
			changed = true
		}
	}
	if !changed {
		return policyJSON
	}
	newGroupsRaw, err := json.Marshal(kept)
	if err != nil {
		return policyJSON
	}
	raw["groups"] = newGroupsRaw
	result, err := json.Marshal(raw)
	if err != nil {
		return policyJSON
	}
	return string(result)
}

// sortGroups 拓扑排序分组，确保父分组在子分组之前
func sortGroups(groups []*group_entity.Group) []*group_entity.Group {
	sorted := make([]*group_entity.Group, 0, len(groups))
	added := make(map[int64]bool)

	for len(sorted) < len(groups) {
		progress := false
		for _, g := range groups {
			if added[g.ID] {
				continue
			}
			if g.ParentID == 0 || added[g.ParentID] {
				sorted = append(sorted, g)
				added[g.ID] = true
				progress = true
			}
		}
		if !progress {
			for _, g := range groups {
				if !added[g.ID] {
					sorted = append(sorted, g)
				}
			}
			break
		}
	}

	return sorted
}
