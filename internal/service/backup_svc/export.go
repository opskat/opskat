package backup_svc

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/credential_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/model/entity/policy_group_entity"
	"github.com/opskat/opskat/internal/model/entity/ssh_agent_source_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/credential_repo"
	"github.com/opskat/opskat/internal/repository/custom_type_repo"
	"github.com/opskat/opskat/internal/repository/forward_repo"
	"github.com/opskat/opskat/internal/repository/group_repo"
	"github.com/opskat/opskat/internal/repository/policy_group_repo"
	"github.com/opskat/opskat/internal/repository/ssh_agent_source_repo"
	"github.com/opskat/opskat/pkg/extension"
)

// Export 导出数据。crypto 是本机凭据加解密服务：含凭据时用它解密密钥字段；不含凭据时也要
// 用它判断无法识别的值是不是本机密文（见 exportSecretVisitor），所以调用方应始终传入。
func Export(ctx context.Context, opts *ExportOptions, crypto CredentialCrypto) (*BackupData, error) {
	allAssets, err := asset_repo.Asset().List(ctx, asset_repo.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("导出资产失败: %w", err)
	}
	allGroups, err := group_repo.Group().List(ctx)
	if err != nil {
		return nil, fmt.Errorf("导出分组失败: %w", err)
	}

	// 构建查找映射
	assetMap := make(map[int64]*asset_entity.Asset, len(allAssets))
	for _, a := range allAssets {
		assetMap[a.ID] = a
	}
	groupMap := make(map[int64]*group_entity.Group, len(allGroups))
	for _, g := range allGroups {
		groupMap[g.ID] = g
	}

	partial := len(opts.AssetIDs) > 0

	// 确定要导出的资产
	var selectedAssets []*asset_entity.Asset
	if partial {
		selectedIDs := make(map[int64]bool)
		for _, id := range opts.AssetIDs {
			selectedIDs[id] = true
		}
		// 自动解析依赖
		if err := resolveDependentAssets(selectedIDs, assetMap); err != nil {
			return nil, err
		}
		for _, a := range allAssets {
			if selectedIDs[a.ID] {
				selectedAssets = append(selectedAssets, a)
			}
		}
	} else {
		selectedAssets = allAssets
	}

	// 收集所需的分组（含祖先链）
	neededGroupIDs := make(map[int64]bool)
	for _, a := range selectedAssets {
		if a.GroupID > 0 {
			collectAncestorGroups(a.GroupID, groupMap, neededGroupIDs)
		}
	}
	var selectedGroups []*group_entity.Group
	if partial {
		for _, g := range allGroups {
			if neededGroupIDs[g.ID] {
				selectedGroups = append(selectedGroups, g)
			}
		}
	} else {
		selectedGroups = allGroups
	}

	data := &BackupData{
		Version:    BackupFormatVersion,
		ExportedAt: time.Now().Format(time.RFC3339),
		Assets:     selectedAssets,
		Groups:     selectedGroups,
	}
	if opts.Shortcuts != "" {
		data.Shortcuts = json.RawMessage(opts.Shortcuts)
	}
	if opts.CustomThemes != "" {
		data.CustomThemes = json.RawMessage(opts.CustomThemes)
	}

	// 收集选中资产 ID 集合（后续模块使用）
	selectedAssetIDs := make(map[int64]bool, len(selectedAssets))
	for _, a := range selectedAssets {
		selectedAssetIDs[a.ID] = true
	}

	// 收集策略组：全量导出包含全部自定义策略组（含未引用），部分导出仅含被引用的策略组
	if opts.IncludePolicyGroups {
		pgs, err := exportPolicyGroups(ctx, selectedAssets, selectedGroups, partial)
		if err != nil {
			return nil, fmt.Errorf("导出策略组失败: %w", err)
		}
		data.PolicyGroups = pgs
	}

	// 凭据处理：通过 AssetTypeHandler (BackupCodec) 统一收集托管凭据引用，密钥字段解密为明文
	// 或彻底清除，备份里不留本机密文。
	includeSecrets := opts.IncludeCredentials && crypto != nil
	if includeSecrets {
		data.IncludesCredentials = true
		creds, err := exportCredentials(ctx, selectedAssets, partial, crypto)
		if err != nil {
			return nil, fmt.Errorf("导出凭据失败: %w", err)
		}
		data.Credentials = creds
	}
	layouts, err := exportAssetSecrets(ctx, data.Assets, crypto, includeSecrets)
	if err != nil {
		return nil, err
	}
	data.SecretLayouts = layouts

	// 端口转发
	if opts.IncludeForwards {
		forwards, err := exportForwards(ctx, selectedAssetIDs)
		if err != nil {
			return nil, fmt.Errorf("导出端口转发失败: %w", err)
		}
		data.Forwards = forwards
	}

	// SSH Agent 来源定义：只含端点定义，不受凭据秘密包含选项控制。
	// 部分导出（AssetIDs 非空）只含被导出 Agent 认证资产引用的来源，
	// 全量导出包含全部来源（含未使用）。
	agentSources, err := exportAgentSources(ctx, selectedAssets, partial)
	if err != nil {
		return nil, fmt.Errorf("导出 SSH Agent 来源失败: %w", err)
	}
	data.AgentSources = agentSources

	// 通用资产用到的自定义类型：与 Agent 来源同一约定，部分导出只含被选中资产
	// 引用的类型，全量导出含全部类型（含未使用）。
	customTypes, err := exportCustomTypes(ctx, selectedAssets, partial)
	if err != nil {
		return nil, fmt.Errorf("导出自定义类型失败: %w", err)
	}
	data.CustomTypes = customTypes

	return data, nil
}

// --- 导出辅助函数 ---

// resolveDependentAssets 递归补全选中资产引用的资产：SSH 隧道列与各类型配置里声明的跳板机、
// 隧道与代理链 SSH 资产。
func resolveDependentAssets(selectedIDs map[int64]bool, assetMap map[int64]*asset_entity.Asset) error {
	changed := true
	for changed {
		changed = false
		for id := range selectedIDs {
			a, ok := assetMap[id]
			if !ok {
				continue
			}
			refIDs, err := referencedAssetIDs(a)
			if err != nil {
				return fmt.Errorf("收集资产 %s 引用的资产失败: %w", a.Name, err)
			}
			for _, refID := range refIDs {
				if _, exists := assetMap[refID]; exists && !selectedIDs[refID] {
					selectedIDs[refID] = true
					changed = true
				}
			}
		}
	}
	return nil
}

// referencedAssetIDs 返回资产引用的全部资产 ID：SSHTunnelID 列加上配置里的资产引用。
func referencedAssetIDs(a *asset_entity.Asset) ([]int64, error) {
	var ids []int64
	if a.SSHTunnelID > 0 {
		ids = append(ids, a.SSHTunnelID)
	}
	err := visitAssetRefs(a, refsOfKind(assettype.BackupRefAsset, func(ref assettype.BackupRef) int64 {
		ids = append(ids, ref.ID)
		return ref.ID
	}))
	return ids, err
}

// collectAncestorGroups 收集分组及其所有祖先
func collectAncestorGroups(groupID int64, groupMap map[int64]*group_entity.Group, result map[int64]bool) {
	for groupID > 0 && !result[groupID] {
		result[groupID] = true
		g, ok := groupMap[groupID]
		if !ok {
			break
		}
		groupID = g.ParentID
	}
}

// CollectGroupPolicyGroupIDs 返回单个分组所有策略列引用的用户自定义策略组 ID（升序去重）。
func CollectGroupPolicyGroupIDs(g *group_entity.Group) []int64 {
	ids := make(map[int64]bool)
	collectGroupPolicyIDsInto(g, ids)
	out := make([]int64, 0, len(ids))
	for id := range ids {
		out = append(out, id)
	}
	slices.Sort(out)
	return out
}

func collectGroupPolicyIDsInto(g *group_entity.Group, ids map[int64]bool) {
	if g == nil {
		return
	}
	collectPolicyIDs(g.CmdPolicy, ids)
	collectPolicyIDs(g.QryPolicy, ids)
	collectPolicyIDs(g.RdsPolicy, ids)
	collectPolicyIDs(g.MgoPolicy, ids)
	collectPolicyIDs(g.KfkPolicy, ids)
	collectPolicyIDs(g.K8sPol, ids)
	collectPolicyIDs(g.EtdPolicy, ids)
	collectPolicyIDs(g.OssPolicy, ids)
	collectExtPolicyIDs(g.ExtPolicy, ids)
}

// collectPolicyGroupIDs 从资产和分组中收集用户自定义策略组 ID（ID>0）
func collectPolicyGroupIDs(assets []*asset_entity.Asset, groups []*group_entity.Group) map[int64]bool {
	ids := make(map[int64]bool)
	for _, a := range assets {
		collectPolicyIDs(a.CmdPolicy, ids)
	}
	for _, g := range groups {
		collectGroupPolicyIDsInto(g, ids)
	}
	return ids
}

// collectExtPolicyIDs 从扩展策略面 map（{<policyType>: ExtensionPolicy}）中收集自定义策略组 ID。
func collectExtPolicyIDs(extPolicyJSON string, ids map[int64]bool) {
	if extPolicyJSON == "" {
		return
	}
	var faces map[string]json.RawMessage
	if err := json.Unmarshal([]byte(extPolicyJSON), &faces); err != nil {
		return
	}
	for _, raw := range faces {
		collectPolicyIDs(string(raw), ids)
	}
}

// collectPolicyIDs 从策略 JSON 中提取 Groups 字段的用户自定义组 ID
func collectPolicyIDs(policyJSON string, ids map[int64]bool) {
	if policyJSON == "" {
		return
	}
	var p struct {
		Groups []string `json:"groups"`
	}
	if err := json.Unmarshal([]byte(policyJSON), &p); err != nil {
		return
	}
	for _, id := range p.Groups {
		if policy_group_entity.IsBuiltinID(id) || policy_group_entity.IsExtensionID(id) {
			continue
		}
		if dbID, err := strconv.ParseInt(id, 10, 64); err == nil && dbID > 0 {
			ids[dbID] = true
		}
	}
}

func exportPolicyGroups(ctx context.Context, assets []*asset_entity.Asset, groups []*group_entity.Group, partial bool) ([]*policy_group_entity.PolicyGroup, error) {
	var pgs []*policy_group_entity.PolicyGroup
	var err error
	if !partial {
		pgs, err = policy_group_repo.PolicyGroup().List(ctx)
		if err != nil {
			return nil, err
		}
	} else {
		pgIDs := collectPolicyGroupIDs(assets, groups)
		if len(pgIDs) == 0 {
			return nil, nil
		}
		ids := make([]int64, 0, len(pgIDs))
		for id := range pgIDs {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		pgs, err = policy_group_repo.PolicyGroup().ListByIDs(ctx, ids)
		if err != nil {
			return nil, err
		}
	}
	if len(pgs) == 0 {
		return nil, nil
	}
	slices.SortFunc(pgs, func(a, b *policy_group_entity.PolicyGroup) int {
		return cmp.Compare(a.ID, b.ID)
	})
	return pgs, nil
}

// visitAssetRefs delegates traversal of the references an asset config holds to the registered
// BackupCodec. An asset whose type is not registered belongs to an extension that is not
// loaded: only its host-owned connection config has a known schema.
func visitAssetRefs(a *asset_entity.Asset, fn assettype.BackupRefVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	if h, ok := assettype.Get(a.Type); ok {
		if codec, ok := assettype.BackupCodecOf(h); ok {
			return codec.VisitBackupRefs(a, fn)
		}
	}
	return assettype.VisitUnregisteredExtensionRefs(a, extension.HostConnectionConfigKey, fn)
}

// refsOfKind adapts fn to the references of one kind, leaving every other reference untouched.
func refsOfKind(kind assettype.BackupRefKind, fn assettype.BackupRefVisitor) assettype.BackupRefVisitor {
	return func(ref assettype.BackupRef) int64 {
		if ref.Kind != kind {
			return ref.ID
		}
		return fn(ref)
	}
}

// visitAssetSecrets delegates secret traversal to the registered BackupCodec. An asset whose
// type is not registered belongs to an extension that is not loaded: its host-owned connection
// secrets keep their schema and every other value is visited as Unclassified.
func visitAssetSecrets(ctx context.Context, a *asset_entity.Asset, opts assettype.BackupCodecOptions, fn assettype.BackupSecretVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	if h, ok := assettype.Get(a.Type); ok {
		if codec, ok := assettype.BackupCodecOf(h); ok {
			return codec.VisitBackupSecrets(ctx, a, opts, fn)
		}
	}
	return assettype.VisitUnregisteredExtensionSecrets(a, extension.HostConnectionConfigKey, fn)
}

// assetCustomTypeSlug returns the custom type the asset's codec reports it is bound to ("" for
// asset types that bind none).
func assetCustomTypeSlug(a *asset_entity.Asset) (string, error) {
	if a.Config == "" {
		return "", nil
	}
	h, ok := assettype.Get(a.Type)
	if !ok {
		return "", nil
	}
	r, ok := h.(assettype.BackupCustomTypeReferrer)
	if !ok {
		return "", nil
	}
	return r.BackupCustomTypeSlug(a)
}

// validateAssetForImport runs the codec's pre-write contract check, if its type has one.
func validateAssetForImport(a *asset_entity.Asset) error {
	h, ok := assettype.Get(a.Type)
	if !ok {
		return nil
	}
	v, ok := h.(assettype.BackupImportValidator)
	if !ok {
		return nil
	}
	return v.ValidateBackupImport(a)
}

// reconcileAssetSchema lets codecs whose schema is resolved at runtime (generic assets bound
// to a custom type) drop values the schema the asset will be stored under no longer accepts.
func reconcileAssetSchema(ctx context.Context, a *asset_entity.Asset, opts assettype.BackupCodecOptions) error {
	h, ok := assettype.Get(a.Type)
	if !ok {
		return nil
	}
	r, ok := h.(assettype.BackupImportReconciler)
	if !ok {
		return nil
	}
	return r.ReconcileBackupImport(ctx, a, opts)
}

// UndecryptableCredentialError 表示某个已保存凭据的密钥字段无法用本机主密钥解密，导出因此中止。
// 携带凭据 ID 与名称，界面据此告诉用户是哪一个凭据、该去凭据管理里删除或重新填写。
type UndecryptableCredentialError struct {
	ID    int64
	Name  string
	Field string // password / private key / passphrase
	Err   error
}

func (e *UndecryptableCredentialError) Error() string {
	return fmt.Sprintf("credential %q (ID %d): decrypt %s: %v", e.Name, e.ID, e.Field, e.Err)
}

func (e *UndecryptableCredentialError) Unwrap() error { return e.Err }

// exportCredentials 导出凭据（解密为明文，按 ID 升序稳定排序）。
// partial=false（全量/自动备份）导出凭据库中全部凭据（含未绑定资产的凭据）；
// partial=true 仅导出选中资产引用的凭据。
func exportCredentials(ctx context.Context, assets []*asset_entity.Asset, partial bool, crypto CredentialCrypto) ([]*BackupCredential, error) {
	var rawCreds []*credential_entity.Credential
	if !partial {
		list, err := credential_repo.Credential().List(ctx)
		if err != nil {
			return nil, err
		}
		rawCreds = list
	} else {
		credIDs := make(map[int64]bool)
		for _, a := range assets {
			if err := visitAssetRefs(a, refsOfKind(assettype.BackupRefCredential, func(ref assettype.BackupRef) int64 {
				credIDs[ref.ID] = true
				return ref.ID
			})); err != nil {
				return nil, fmt.Errorf("收集资产 %s 凭据引用失败: %w", a.Name, err)
			}
		}
		if len(credIDs) == 0 {
			return nil, nil
		}
		ids := make([]int64, 0, len(credIDs))
		for id := range credIDs {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		for _, credID := range ids {
			cred, err := credential_repo.Credential().Find(ctx, credID)
			if err != nil {
				logger.Ctx(ctx).Warn("credential not found during export", zap.Int64("id", credID), zap.Error(err))
				continue
			}
			rawCreds = append(rawCreds, cred)
		}
	}
	if len(rawCreds) == 0 {
		return nil, nil
	}

	slices.SortFunc(rawCreds, func(a, b *credential_entity.Credential) int {
		return cmp.Compare(a.ID, b.ID)
	})

	result := make([]*BackupCredential, 0, len(rawCreds))
	for _, cred := range rawCreds {
		bc := &BackupCredential{Credential: *cred}
		decrypt := func(field, ciphertext string) (string, error) {
			if ciphertext == "" {
				return "", nil
			}
			plain, err := crypto.Decrypt(ciphertext)
			if err != nil {
				return "", &UndecryptableCredentialError{ID: cred.ID, Name: cred.Name, Field: field, Err: err}
			}
			return plain, nil
		}
		var err error
		if bc.PlainPassword, err = decrypt("password", cred.Password); err != nil {
			return nil, err
		}
		if bc.PlainPrivateKey, err = decrypt("private key", cred.PrivateKey); err != nil {
			return nil, err
		}
		if bc.PlainPassphrase, err = decrypt("passphrase", cred.Passphrase); err != nil {
			return nil, err
		}
		// 清除密文，备份里只留明文（整份备份再整体加密）。
		bc.Password, bc.PrivateKey, bc.Passphrase = "", "", ""
		result = append(result, bc)
	}
	return result, nil
}

// exportAssetSecrets 通过 BackupCodec 把全部资产配置中的密钥字段转成备份形态（见
// exportSecretVisitor）：includeSecrets 时解密为明文，否则清除密钥字段与托管凭据引用。返回
// 逐资产以明文导出的密钥字段。
func exportAssetSecrets(ctx context.Context, assets []*asset_entity.Asset, crypto CredentialCrypto, includeSecrets bool) (map[int64][]string, error) {
	types := make(map[string]*custom_type_entity.CustomType)
	opts := assettype.BackupCodecOptions{
		Strip: !includeSecrets,
		CustomType: func(slug string) (*custom_type_entity.CustomType, error) {
			return lookupCustomType(ctx, types, slug)
		},
	}
	secrets := newExportSecretVisitor(crypto, includeSecrets)
	for _, a := range assets {
		if err := visitAssetSecrets(ctx, a, opts, secrets.visitor(a.ID)); err != nil {
			return nil, fmt.Errorf("导出资产 %s 的密钥字段失败: %w", a.Name, err)
		}
		if includeSecrets {
			continue
		}
		if err := visitAssetRefs(a, refsOfKind(assettype.BackupRefCredential, func(assettype.BackupRef) int64 { return 0 })); err != nil {
			return nil, fmt.Errorf("清除资产 %s 凭据引用失败: %w", a.Name, err)
		}
	}
	return secrets.result(), nil
}

// lookupCustomType 按标识查找自定义类型，在一次导出内缓存结果（同类型的多个资产
// 只查一次）。类型不存在（已被删除但资产未清理等异常情况）时返回 nil, nil，调用方
// 按“无法确定字段是否为密钥”处理，不阻塞整体导出。
func lookupCustomType(ctx context.Context, cache map[string]*custom_type_entity.CustomType, slug string) (*custom_type_entity.CustomType, error) {
	if slug == "" {
		return nil, nil
	}
	if ct, ok := cache[slug]; ok {
		return ct, nil
	}
	ct, err := custom_type_repo.CustomType().FindBySlug(ctx, slug)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			cache[slug] = nil
			return nil, nil
		}
		return nil, err
	}
	cache[slug] = ct
	return ct, nil
}

// exportCustomTypes 导出通用资产引用的自定义类型定义。
//
// partial=true 时只导出被选中通用资产引用的类型；partial=false（全量）时导出
// 全部类型，包括当前未被任何资产引用的（与 exportAgentSources 同一约定）。
func exportCustomTypes(ctx context.Context, assets []*asset_entity.Asset, partial bool) ([]*custom_type_entity.CustomType, error) {
	if !partial {
		list, err := custom_type_repo.CustomType().List(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(list, func(a, b *custom_type_entity.CustomType) int {
			return cmp.Compare(a.ID, b.ID)
		})
		return list, nil
	}

	// 与密钥解密 / 清除共用 lookupCustomType：同一个类型只查一次，只有"类型不存在"被
	// 容忍（资产引用了已不存在的类型时没有定义可导出），其余查询错误原样返回。
	cache := make(map[string]*custom_type_entity.CustomType)
	var result []*custom_type_entity.CustomType
	for _, a := range assets {
		slug, err := assetCustomTypeSlug(a)
		if err != nil {
			return nil, fmt.Errorf("读取资产 %s 绑定的自定义类型失败: %w", a.Name, err)
		}
		if slug == "" {
			continue
		}
		if _, seen := cache[slug]; seen {
			continue
		}
		ct, err := lookupCustomType(ctx, cache, slug)
		if err != nil {
			return nil, fmt.Errorf("资产 %s 引用的自定义类型 %q: %w", a.Name, slug, err)
		}
		if ct != nil {
			result = append(result, ct)
		}
	}
	slices.SortFunc(result, func(a, b *custom_type_entity.CustomType) int {
		return cmp.Compare(a.ID, b.ID)
	})
	return result, nil
}

// exportAgentSources 导出 SSH Agent 来源定义（按 ID 升序稳定排序）。
//
// partial=true 时只导出被选中 Agent 认证 SSH 资产引用的来源；
// partial=false（全量）时导出全部来源，包括当前未使用的。
// 来源实体只含端点定义，任何情况下都不会导出身份、公钥、签名或运行时 payload。
func exportAgentSources(ctx context.Context, assets []*asset_entity.Asset, partial bool) ([]*ssh_agent_source_entity.SSHAgentSource, error) {
	if !partial {
		list, err := ssh_agent_source_repo.SSHAgentSource().List(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(list, func(a, b *ssh_agent_source_entity.SSHAgentSource) int {
			return cmp.Compare(a.ID, b.ID)
		})
		return list, nil
	}

	// 收集被导出资产（Agent 认证或 Agent 转发）引用的来源 ID。
	sourceIDs := make(map[int64]bool)
	for _, a := range assets {
		if err := visitAssetRefs(a, refsOfKind(assettype.BackupRefAgentSource, func(ref assettype.BackupRef) int64 {
			sourceIDs[ref.ID] = true
			return ref.ID
		})); err != nil {
			return nil, fmt.Errorf("收集资产 %s 引用的 SSH Agent 来源失败: %w", a.Name, err)
		}
	}
	if len(sourceIDs) == 0 {
		return nil, nil
	}

	ids := make([]int64, 0, len(sourceIDs))
	for id := range sourceIDs {
		ids = append(ids, id)
	}
	slices.Sort(ids)

	var result []*ssh_agent_source_entity.SSHAgentSource
	for _, id := range ids {
		src, err := ssh_agent_source_repo.SSHAgentSource().Find(ctx, id)
		if err != nil {
			logger.Ctx(ctx).Warn("ssh agent source not found during export", zap.Int64("id", id), zap.Error(err))
			continue
		}
		result = append(result, src)
	}
	return result, nil
}

// exportForwards 导出关联的端口转发配置
func exportForwards(ctx context.Context, assetIDs map[int64]bool) ([]*BackupForward, error) {
	configs, err := forward_repo.Forward().ListConfigs(ctx)
	if err != nil {
		return nil, err
	}
	var result []*BackupForward
	for _, config := range configs {
		if !assetIDs[config.AssetID] {
			continue
		}
		rules, err := forward_repo.Forward().ListRulesByConfigID(ctx, config.ID)
		if err != nil {
			return nil, fmt.Errorf("导出转发规则失败: %w", err)
		}
		result = append(result, &BackupForward{
			ForwardConfig: *config,
			Rules:         rules,
		})
	}
	return result, nil
}
