package backup_svc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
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
)

// Import 导入备份数据（不原地修改入参 data）。
//
// 预检通过后，各模块在同一个事务里按依赖顺序导入：被引用的实体（策略组、Agent 来源、凭据、
// 自定义类型、分组）先于引用它们的资产，端口转发最后；事务提交后才关闭 / 失效受影响资产的连接。
func Import(ctx context.Context, input *BackupData, opts *ImportOptions, crypto CredentialCrypto) (*ImportResult, error) {
	if input == nil {
		return nil, errors.New("备份数据为空")
	}
	data := cloneBackupData(input)
	secrets, err := newSecretImportPolicy(data)
	if err != nil {
		return nil, err
	}

	// Agent 预检在写入前执行：重复来源 ID、缺失来源引用和畸形 Agent 字段
	// 都在任何写入（含 replace 模式的清空）之前拒绝。
	if opts.ImportAssets {
		if err := precheckAgentSources(data); err != nil {
			return nil, err
		}
	}

	ic := newImportContext(ctx, data, opts, crypto, secrets)
	err = db.Ctx(ctx).Transaction(func(tx *gorm.DB) error {
		ic.tx = tx
		for _, step := range []func() error{
			ic.importPolicyGroups,
			ic.importAgentSources,
			ic.importCredentials,
			ic.importCustomTypes,
			ic.importGroups,
			ic.importAssets,
			ic.importForwards,
			ic.collectCredentialReplacedAssets,
		} {
			if err := step(); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	ic.releaseAffectedAssets()
	ic.passThroughClientSettings()
	return ic.result, nil
}

// importContext 是一次导入里各步骤共享的状态：入参、事务、备份 ID 到新 ID 的映射与导入结果。
// 每个步骤只读它依赖的前序步骤填好的映射，并填好自己负责的那张。
type importContext struct {
	ctx     context.Context
	tx      *gorm.DB
	data    *BackupData
	opts    *ImportOptions
	crypto  CredentialCrypto
	secrets secretImportPolicy
	result  *ImportResult

	isReplace           bool
	importInlineSecrets bool

	pgIDMap          map[int64]int64
	agentSourceIDMap map[int64]int64
	credIDMap        map[int64]int64
	groupIDMap       map[int64]int64
	assetIDMap       map[int64]int64
	pgRefs           policyGroupRefResolver
	// localTypesBySlug 是导入后资产实际绑定的本地类型（保留本地版本的标识）；
	// customTypesBySlug 是备份自带的类型定义，备份里的值按它解读。
	localTypesBySlug  map[string]*custom_type_entity.CustomType
	customTypesBySlug map[string]*custom_type_entity.CustomType

	// replacedAssetIDs 是 replace 模式被清除的活跃资产，提交后关闭其会话与连接池；
	// invalidatedAssetIDs 是仍在但依赖被替换（凭据、端口转发）的资产，提交后失效连接池。
	replacedAssetIDs    []int64
	invalidatedAssetIDs []int64
}

func newImportContext(ctx context.Context, data *BackupData, opts *ImportOptions, crypto CredentialCrypto, secrets secretImportPolicy) *importContext {
	return &importContext{
		ctx:                 ctx,
		data:                data,
		opts:                opts,
		crypto:              crypto,
		secrets:             secrets,
		result:              &ImportResult{},
		isReplace:           opts.Mode != "merge",
		importInlineSecrets: data.IncludesCredentials && opts.ImportCredentials,
		pgIDMap:             make(map[int64]int64),
		agentSourceIDMap:    make(map[int64]int64),
		credIDMap:           make(map[int64]int64),
		groupIDMap:          make(map[int64]int64),
		assetIDMap:          make(map[int64]int64),
		localTypesBySlug:    make(map[string]*custom_type_entity.CustomType),
	}
}

// importPolicyGroups 导入策略组。
func (ic *importContext) importPolicyGroups() error {
	if !ic.opts.ImportPolicyGroups {
		return nil
	}
	if ic.isReplace {
		if err := ic.tx.Exec("DELETE FROM policy_groups").Error; err != nil {
			return fmt.Errorf("清除策略组失败: %w", err)
		}
	}
	for _, pg := range ic.data.PolicyGroups {
		oldID := pg.ID
		pg.ID = 0
		if err := ic.tx.Create(pg).Error; err != nil {
			return fmt.Errorf("创建策略组 %s 失败: %w", pg.Name, err)
		}
		ic.pgIDMap[oldID] = pg.ID
		ic.result.PolicyGroupsImported++
	}
	return nil
}

// importAgentSources 导入 SSH Agent 来源（先建来源，再建 Agent 认证资产）。
func (ic *importContext) importAgentSources() error {
	if !ic.opts.ImportAssets {
		return nil
	}
	if ic.isReplace && (len(ic.data.Assets) > 0 || len(ic.data.AgentSources) > 0) {
		if err := ic.tx.Exec("DELETE FROM ssh_agent_sources").Error; err != nil {
			return fmt.Errorf("清除 SSH Agent 来源失败: %w", err)
		}
	}
	for _, src := range ic.data.AgentSources {
		oldID := src.ID
		src.ID = 0
		if err := ic.tx.Create(src).Error; err != nil {
			return fmt.Errorf("创建 SSH Agent 来源 %s 失败: %w", src.Name, err)
		}
		ic.agentSourceIDMap[oldID] = src.ID
		ic.result.AgentSourcesImported++
	}
	return nil
}

// importCredentials 导入托管凭据，明文字段用本机加密服务重新加密。
func (ic *importContext) importCredentials() error {
	if !ic.opts.ImportCredentials {
		return nil
	}
	if ic.isReplace {
		if err := ic.tx.Exec("DELETE FROM credentials").Error; err != nil {
			return fmt.Errorf("清除凭据失败: %w", err)
		}
	}
	if len(ic.data.Credentials) == 0 {
		return nil
	}
	if ic.crypto == nil {
		return errors.New("导入凭据失败: 缺少加密服务")
	}
	for _, bc := range ic.data.Credentials {
		oldID := bc.ID
		cred := bc.Credential
		cred.ID = 0
		if bc.PlainPassword != "" {
			encrypted, err := ic.crypto.Encrypt(bc.PlainPassword)
			if err != nil {
				return fmt.Errorf("加密密码失败: %w", err)
			}
			cred.Password = encrypted
		}
		if bc.PlainPrivateKey != "" {
			encrypted, err := ic.crypto.Encrypt(bc.PlainPrivateKey)
			if err != nil {
				return fmt.Errorf("加密私钥失败: %w", err)
			}
			cred.PrivateKey = encrypted
		}
		if bc.PlainPassphrase != "" {
			encrypted, err := ic.crypto.Encrypt(bc.PlainPassphrase)
			if err != nil {
				return fmt.Errorf("加密 passphrase 失败: %w", err)
			}
			cred.Passphrase = encrypted
		}
		if err := ic.tx.Create(&cred).Error; err != nil {
			return fmt.Errorf("创建凭据 %s 失败: %w", cred.Name, err)
		}
		ic.credIDMap[oldID] = cred.ID
		ic.result.CredentialsImported++
	}
	return nil
}

// importCustomTypes 导入自定义类型。以标识（slug）而非自增 ID 跨库引用（Design decision 13），
// 不需要像其他实体那样维护 ID 重映射表：replace 模式用备份替换本地类型，但不删导入后仍留在
// 本地的活跃资产（status = 1）在用的类型（Design decision 14：不出现没有类型的孤儿资产）——
// 备份里有资产时本地资产全被替换，类型随之全部清掉；备份里没有资产时本地活跃资产都留下，
// 它们在用的类型保留本地版本。
func (ic *importContext) importCustomTypes() error {
	if ic.opts.ImportAssets {
		if err := ic.storeCustomTypes(); err != nil {
			return err
		}
	}
	ic.customTypesBySlug = make(map[string]*custom_type_entity.CustomType, len(ic.data.CustomTypes))
	for _, ct := range ic.data.CustomTypes {
		ic.customTypesBySlug[ct.Slug] = ct
	}
	return nil
}

func (ic *importContext) storeCustomTypes() error {
	ctx, tx := ic.ctx, ic.tx
	localAssetsSurvive := !ic.isReplace || len(ic.data.Assets) == 0
	if ic.isReplace {
		var inUse []string
		if localAssetsSurvive {
			slugs, err := ic.customTypesUsedByActiveAssets()
			if err != nil {
				return err
			}
			inUse = slugs
		}
		var wipe *gorm.DB
		if len(inUse) > 0 {
			wipe = tx.Exec("DELETE FROM custom_types WHERE slug NOT IN ?", inUse)
		} else {
			wipe = tx.Exec("DELETE FROM custom_types")
		}
		if err := wipe.Error; err != nil {
			return fmt.Errorf("清除自定义类型失败: %w", err)
		}
	}
	for _, ct := range ic.data.CustomTypes {
		if err := ct.Validate(); err != nil {
			return fmt.Errorf("%s: %w", policy.PolicyFmt(ctx,
				"custom type %s in the backup is invalid", "备份中的自定义类型 %s 无效", ct.Slug), err)
		}
		if localAssetsSurvive {
			var existing custom_type_entity.CustomType
			err := tx.Where("slug = ?", ct.Slug).First(&existing).Error
			switch {
			case err == nil:
				ic.localTypesBySlug[ct.Slug] = &existing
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
		ic.result.CustomTypesImported++
	}
	return nil
}

// customTypesUsedByActiveAssets 返回本地活跃资产（status = 1）绑定的自定义类型标识。
func (ic *importContext) customTypesUsedByActiveAssets() ([]string, error) {
	var active []*asset_entity.Asset
	if err := ic.tx.Where("status = ?", asset_entity.StatusActive).Find(&active).Error; err != nil {
		return nil, fmt.Errorf("查询在用的自定义类型失败: %w", err)
	}
	var slugs []string
	for _, a := range active {
		slug, err := assetCustomTypeSlug(a)
		if err != nil {
			return nil, fmt.Errorf("读取资产 %s 绑定的自定义类型失败: %w", a.Name, err)
		}
		if slug != "" && !slices.Contains(slugs, slug) {
			slugs = append(slugs, slug)
		}
	}
	return slugs, nil
}

// importGroups 导入分组（父分组先于子分组），并准备资产与分组共用的策略组引用解析。
func (ic *importContext) importGroups() error {
	if !ic.opts.ImportAssets {
		return nil
	}
	resolver, err := newPolicyGroupRefResolver(ic.ctx, ic.tx, ic.data.PolicyGroups, ic.pgIDMap)
	if err != nil {
		return err
	}
	ic.pgRefs = resolver
	if ic.isReplace && (len(ic.data.Assets) > 0 || len(ic.data.Groups) > 0) {
		if err := ic.tx.Exec("DELETE FROM groups").Error; err != nil {
			return fmt.Errorf("清除分组失败: %w", err)
		}
	}
	for _, g := range sortGroups(ic.data.Groups) {
		oldID := g.ID
		g.ID = 0
		if g.ParentID > 0 {
			if newID, ok := ic.groupIDMap[g.ParentID]; ok {
				g.ParentID = newID
			} else {
				g.ParentID = 0
			}
		}
		RemapGroupPolicyGroupIDs(g, ic.pgRefs.resolve)
		if err := ic.tx.Create(g).Error; err != nil {
			return fmt.Errorf("创建分组 %s 失败: %w", g.Name, err)
		}
		ic.groupIDMap[oldID] = g.ID
		ic.result.GroupsImported++
	}
	return nil
}

// importAssets 导入资产：先逐个建好（分组、策略组、凭据与 Agent 来源引用已能映射），
// 全部建好后再回填资产之间的引用。
func (ic *importContext) importAssets() error {
	if !ic.opts.ImportAssets || len(ic.data.Assets) == 0 {
		return nil
	}
	if ic.isReplace {
		if err := ic.tx.Model(&asset_entity.Asset{}).
			Where("status = ?", asset_entity.StatusActive).
			Pluck("id", &ic.replacedAssetIDs).Error; err != nil {
			return fmt.Errorf("查询待替换资产失败: %w", err)
		}
		if err := ic.tx.Exec("DELETE FROM assets").Error; err != nil {
			return fmt.Errorf("清除资产失败: %w", err)
		}
	}

	for _, a := range ic.data.Assets {
		oldID := a.ID
		a.ID = 0
		if a.GroupID > 0 {
			if newID, ok := ic.groupIDMap[a.GroupID]; ok {
				a.GroupID = newID
			} else {
				a.GroupID = 0
			}
		}
		remapAssetPolicyGroupIDs(a, ic.pgRefs.resolve)
		if err := ic.prepareAssetForStore(a, oldID); err != nil {
			return err
		}
		if err := ic.tx.Create(a).Error; err != nil {
			return fmt.Errorf("创建资产 %s 失败: %w", a.Name, err)
		}
		ic.assetIDMap[oldID] = a.ID
		ic.result.AssetsImported++
	}

	// 回填所有资产的跳板机、SSH 隧道与代理链 SSH 引用（映射不到时显式清零）
	for _, a := range ic.data.Assets {
		changed, err := remapAssetRefs(ic.ctx, a, ic.assetIDMap)
		if err != nil {
			return fmt.Errorf("重映射资产 %s 引用的资产失败: %w", a.Name, err)
		}
		if changed {
			if err := ic.tx.Save(a).Error; err != nil {
				return fmt.Errorf("更新资产引用失败: %w", err)
			}
		}
	}
	return nil
}

// prepareAssetForStore remaps the asset's managed credential and SSH agent source references
// and strips or re-encrypts its secrets through the asset type's BackupCodec. Only values the
// secret policy identifies as plaintext are transformed; source ciphertext carried verbatim
// stays as is. Any encryption failure returns an error so plaintext is never written into
// SQLite.
//
// Values in the backup are read against the backup's own custom types; the asset is stored
// against the type it ends up bound to (the surviving local version in merge mode, otherwise
// the one imported from the backup).
func (ic *importContext) prepareAssetForStore(a *asset_entity.Asset, oldID int64) error {
	ctx, secrets := ic.ctx, ic.secrets
	backupOpts := assettype.BackupCodecOptions{
		CustomType: func(slug string) (*custom_type_entity.CustomType, error) {
			return ic.customTypesBySlug[slug], nil
		},
	}
	storeOpts := assettype.BackupCodecOptions{
		CustomType: func(slug string) (*custom_type_entity.CustomType, error) {
			if local, ok := ic.localTypesBySlug[slug]; ok {
				return local, nil
			}
			return ic.customTypesBySlug[slug], nil
		},
	}

	if !ic.importInlineSecrets {
		stripOpts := backupOpts
		stripOpts.Strip = true
		strip := func(assettype.BackupSecret, string) (string, error) { return "", nil }
		if err := visitAssetSecrets(ctx, a, stripOpts, secrets.visitor(a.Type, oldID, strip)); err != nil {
			return fmt.Errorf("清除资产 %s 的密钥字段失败: %w", a.Name, err)
		}
	}
	if err := reconcileAssetSchema(ctx, a, storeOpts); err != nil {
		return fmt.Errorf("对齐资产 %s 的配置失败: %w", a.Name, err)
	}
	// 资产引用要等全部资产建好才有新 ID，留给 remapAssetRefs 回填。
	if err := visitAssetRefs(a, func(ref assettype.BackupRef) int64 {
		switch ref.Kind {
		case assettype.BackupRefCredential:
			if newID, ok := ic.credIDMap[ref.ID]; ok {
				return newID
			}
			if secrets.keepsCredentialRef(a.Type) {
				return ref.ID
			}
			return 0
		case assettype.BackupRefAgentSource:
			// precheckAgentSources 已保证引用的来源都在备份里。
			return ic.agentSourceIDMap[ref.ID]
		default:
			return ref.ID
		}
	}); err != nil {
		return fmt.Errorf("重映射资产 %s 的凭据与 SSH Agent 来源引用失败: %w", a.Name, err)
	}
	encrypt := func(_ assettype.BackupSecret, plain string) (string, error) {
		if ic.crypto == nil {
			return "", errors.New("缺少加密服务")
		}
		return ic.crypto.Encrypt(plain)
	}
	if err := visitAssetSecrets(ctx, a, storeOpts, secrets.visitor(a.Type, oldID, encrypt)); err != nil {
		return fmt.Errorf("重新加密资产 %s 的密钥字段失败: %w", a.Name, err)
	}
	return nil
}

// importForwards 导入端口转发；只导入所属资产也随本次导入的配置。
func (ic *importContext) importForwards() error {
	if !ic.opts.ImportForwards {
		return nil
	}
	tx := ic.tx
	if ic.isReplace {
		if len(ic.replacedAssetIDs) == 0 {
			var fwdAssetIDs []int64
			if err := tx.Model(&forward_entity.ForwardConfig{}).Distinct("asset_id").Pluck("asset_id", &fwdAssetIDs).Error; err != nil {
				return fmt.Errorf("查询待失效端口转发资产失败: %w", err)
			}
			ic.invalidatedAssetIDs = append(ic.invalidatedAssetIDs, fwdAssetIDs...)
		}
		if err := tx.Exec("DELETE FROM forward_rules").Error; err != nil {
			return fmt.Errorf("清除转发规则失败: %w", err)
		}
		if err := tx.Exec("DELETE FROM forward_configs").Error; err != nil {
			return fmt.Errorf("清除转发配置失败: %w", err)
		}
	}
	for _, bf := range ic.data.Forwards {
		newAssetID, ok := ic.assetIDMap[bf.AssetID]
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
		ic.result.ForwardsImported++
	}
	return nil
}

// collectCredentialReplacedAssets 在替换了凭据但未替换资产时，记下现有活跃资产：它们可能
// 缓存了旧凭据，提交后要失效连接池。
func (ic *importContext) collectCredentialReplacedAssets() error {
	if !ic.isReplace || !ic.opts.ImportCredentials || len(ic.replacedAssetIDs) > 0 {
		return nil
	}
	var activeIDs []int64
	if err := ic.tx.Model(&asset_entity.Asset{}).Where("status = ?", asset_entity.StatusActive).Pluck("id", &activeIDs).Error; err != nil {
		return fmt.Errorf("查询待失效资产失败: %w", err)
	}
	ic.invalidatedAssetIDs = append(ic.invalidatedAssetIDs, activeIDs...)
	return nil
}

// releaseAffectedAssets 在事务提交后关闭被替换资产的运行中会话与连接池，并失效依赖被替换的资产。
func (ic *importContext) releaseAffectedAssets() {
	closedSet := make(map[int64]bool, len(ic.replacedAssetIDs))
	for _, id := range ic.replacedAssetIDs {
		if id <= 0 || closedSet[id] {
			continue
		}
		closedSet[id] = true
		assetconn.CloseAsset(ic.ctx, id)
	}
	invalidatedSet := make(map[int64]bool, len(ic.invalidatedAssetIDs))
	for _, id := range ic.invalidatedAssetIDs {
		if id <= 0 || closedSet[id] || invalidatedSet[id] {
			continue
		}
		invalidatedSet[id] = true
		assetconn.InvalidateAsset(ic.ctx, id)
	}
}

// passThroughClientSettings 把客户端设置（快捷键、自定义主题）原样交回前端应用。
func (ic *importContext) passThroughClientSettings() {
	if ic.opts.ImportShortcuts && len(ic.data.Shortcuts) > 0 {
		ic.result.Shortcuts = string(ic.data.Shortcuts)
	}
	if ic.opts.ImportThemes && len(ic.data.CustomThemes) > 0 {
		ic.result.CustomThemes = string(ic.data.CustomThemes)
	}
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
	if src.SecretLayouts != nil {
		out.SecretLayouts = make(map[int64][]string, len(src.SecretLayouts))
		for id, fields := range src.SecretLayouts {
			out.SecretLayouts[id] = slices.Clone(fields)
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
//   - 资产（编解码声明的 Agent 来源引用）引用了备份中不存在的来源；
//   - 资产类型自己的导入前契约不成立（BackupImportValidator，如 SSH 的 Agent 指纹非法、
//     非 Agent 认证携带来源字段等）。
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
		var missing error
		if err := visitAssetRefs(a, refsOfKind(assettype.BackupRefAgentSource, func(ref assettype.BackupRef) int64 {
			if missing == nil && !seen[ref.ID] {
				missing = fmt.Errorf("资产 %s 的 %s 引用的 Agent 来源 %d 不在备份中", a.Name, ref.Field, ref.ID)
			}
			return ref.ID
		})); err != nil {
			return fmt.Errorf("资产 %s 的配置无法解析: %w", a.Name, err)
		}
		if missing != nil {
			return missing
		}
		if err := validateAssetForImport(a); err != nil {
			return fmt.Errorf("资产 %s 的配置无效: %w", a.Name, err)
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

// remapAssetRefs 将资产的 SSHTunnelID 列及配置中的资产引用重映射到新 ID；
// 无法映射的引用显式清零（代理链的 SSH 层整层移除），避免悬空或串号到目标库中的其它资产。
func remapAssetRefs(ctx context.Context, a *asset_entity.Asset, assetIDMap map[int64]int64) (bool, error) {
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
	err := visitAssetRefs(a, refsOfKind(assettype.BackupRefAsset, func(ref assettype.BackupRef) int64 {
		newRefID, ok := assetIDMap[ref.ID]
		if !ok {
			logger.Ctx(ctx).Warn("unmapped ssh ref cleared on import",
				zap.String("asset", a.Name), zap.String("field", ref.Field), zap.Int64("oldRefID", ref.ID))
		}
		if newRefID != ref.ID {
			changed = true
		}
		return newRefID
	}))
	return changed, err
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
