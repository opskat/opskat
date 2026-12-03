package import_svc

import (
	"context"
	"fmt"
	"strings"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/pkg/dbutil"
	"github.com/opskat/opskat/internal/service/asset_svc"
	"github.com/opskat/opskat/internal/service/group_svc"
)

// 单条导入结果状态常量
const (
	ImportStatusImported = "imported"
	ImportStatusSkipped  = "skipped"
	ImportStatusFailed   = "failed"
)

// 冲突处理策略常量
const (
	ConflictPolicySkip      = "skip"
	ConflictPolicyOverwrite = "overwrite"
	ConflictPolicyDuplicate = "duplicate"
)

// skipReason 跳过原因（已存在且策略为跳过）
const skipReason = "已存在，未开启覆盖"

// ImportResult 导入结果汇总
type ImportResult struct {
	Total   int                `json:"total"`
	Success int                `json:"success"`
	Skipped int                `json:"skipped"`
	Failed  int                `json:"failed"`
	Errors  []ImportError      `json:"errors"`
	Items   []ImportItemResult `json:"items,omitempty"`
}

// ImportError 单条跳过/失败明细（向后兼容旧前端）
type ImportError struct {
	Name   string `json:"name"`
	Status string `json:"status"` // skipped | failed
	Reason string `json:"reason"`
}

// ImportItemResult 每条选中项的规范化结果记录
type ImportItemResult struct {
	Name    string `json:"name"`
	Status  string `json:"status"` // imported | skipped | failed
	Reason  string `json:"reason,omitempty"`
	AssetID int64  `json:"assetId,omitempty"`
}

func (r *ImportResult) addImported(name string, assetID int64) {
	r.Success++
	r.Items = append(r.Items, ImportItemResult{
		Name:    name,
		Status:  ImportStatusImported,
		AssetID: assetID,
	})
}

func (r *ImportResult) addFailed(name, reason string) {
	r.Failed++
	r.Errors = append(r.Errors, ImportError{Name: name, Status: ImportStatusFailed, Reason: reason})
	r.Items = append(r.Items, ImportItemResult{
		Name:   name,
		Status: ImportStatusFailed,
		Reason: reason,
	})
}

func (r *ImportResult) addSkipped(name string) {
	r.Skipped++
	r.Errors = append(r.Errors, ImportError{Name: name, Status: ImportStatusSkipped, Reason: skipReason})
	r.Items = append(r.Items, ImportItemResult{
		Name:   name,
		Status: ImportStatusSkipped,
		Reason: skipReason,
	})
}

// PreviewGroup 预览分组
type PreviewGroup struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// PreviewItem 预览条目
type PreviewItem struct {
	Index       int    `json:"index"` // 在原始列表中的索引
	AssetType   string `json:"assetType"`
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Username    string `json:"username"`
	AuthType    string `json:"authType"`
	GroupID     string `json:"groupId"`           // 分组标识（Tabby UUID / WindTerm 路径 / RDP Excel 分组名）
	GroupName   string `json:"groupName"`         // 展示用分组名
	Exists      bool   `json:"exists"`            // 是否已存在
	HasPassword bool   `json:"hasPassword"`       // 源数据/vault 中是否有密码
	Reason      string `json:"reason"`            // 解析失败原因（仅失败条目有值）
	Warning     string `json:"warning,omitempty"` // 非致命告警提示
}

// PreviewResult 预览结果
type PreviewResult struct {
	Groups   []PreviewGroup `json:"groups"`
	Items    []PreviewItem  `json:"items"`
	HasVault bool           `json:"hasVault"` // 是否有加密 vault
}

// ImportOptions 导入选项
type ImportOptions struct {
	Passphrase     string `json:"passphrase"`               // Tabby vault 密码
	Overwrite      bool   `json:"overwrite"`                // 兼容字段：ConflictPolicy 为空时 true 等价 "overwrite"
	ConflictPolicy string `json:"conflictPolicy,omitempty"` // "" | "skip" | "overwrite" | "duplicate"
	TargetGroupID  int64  `json:"targetGroupId,omitempty"`  // 可选目标父分组 ID（0 保持原分组结构）
}

// resolveConflictPolicy 解析冲突策略，保持与旧 Overwrite 布尔字段的完全兼容。
func resolveConflictPolicy(opts ImportOptions) (string, error) {
	switch strings.ToLower(strings.TrimSpace(opts.ConflictPolicy)) {
	case "":
		if opts.Overwrite {
			return ConflictPolicyOverwrite, nil
		}
		return ConflictPolicySkip, nil
	case ConflictPolicySkip:
		return ConflictPolicySkip, nil
	case ConflictPolicyOverwrite:
		return ConflictPolicyOverwrite, nil
	case ConflictPolicyDuplicate:
		return ConflictPolicyDuplicate, nil
	default:
		return "", fmt.Errorf("不支持的冲突策略: %s", opts.ConflictPolicy)
	}
}

type existingAssetIndex struct {
	all       []*asset_entity.Asset
	byKey     map[string]*asset_entity.Asset
	usedNames map[string]bool
}

type pendingReference struct {
	assetID     int64
	jumpHostRef string
	wasExisting bool
}

// importTarget 抽象不同资产类型的去重、构资、覆盖合并与二阶段引用回填，
// 让共享落库管道完全不依赖资产类型字符串分支（遵循 OCP）。
type importTarget interface {
	LoadExisting(ctx context.Context) (*existingAssetIndex, error)
	DedupKey(entry *ParsedEntry) string
	PrepareEntry(entry *ParsedEntry) error
	BuildNewAsset(entry *ParsedEntry, name string, groupID int64) (*asset_entity.Asset, error)
	MergeOverwrite(existing *asset_entity.Asset, entry *ParsedEntry, name string, groupID int64) error
	// ResolveReferences 回填跨资产引用，返回需在提交后失效连接的已有资产 ID；
	// 任何写库错误都会使整批事务回滚。
	ResolveReferences(ctx context.Context, existingAll []*asset_entity.Asset, refNameToID map[string]int64, writtenAssets map[int64]*asset_entity.Asset, refs []pendingReference) ([]int64, error)
}

// previewImporter 使用统一管道生成导入预览（不写库）。
func previewImporter(ctx context.Context, imp Importer, files []SourceFile) (*PreviewResult, error) {
	desc := imp.Descriptor()
	if err := validateSourceFiles(desc, files); err != nil {
		return nil, err
	}
	batch, err := imp.Parse(files, ParseOptions{})
	if err != nil {
		return nil, err
	}
	if batch == nil || batch.target == nil {
		return nil, fmt.Errorf("导入源 %s 返回了无效的解析结果", desc.ID)
	}

	existingIdx, err := batch.target.LoadExisting(ctx)
	if err != nil {
		return nil, err
	}

	items := make([]PreviewItem, 0, len(batch.Entries))
	for i := range batch.Entries {
		entry := &batch.Entries[i]
		assetType := entry.AssetType
		if assetType == "" {
			assetType = desc.AssetType
		}
		exists := false
		if entry.Host != "" {
			key := batch.target.DedupKey(entry)
			exists = key != "" && existingIdx.byKey[key] != nil
		}
		items = append(items, PreviewItem{
			Index:       entry.Index,
			AssetType:   assetType,
			Name:        entry.Name,
			Host:        entry.Host,
			Port:        entry.Port,
			Username:    entry.Username,
			AuthType:    entry.AuthType,
			GroupID:     entry.GroupID,
			GroupName:   entry.GroupName,
			Exists:      exists,
			HasPassword: entry.HasPassword,
			Reason:      entry.Reason,
			Warning:     entry.Warning,
		})
	}

	return &PreviewResult{
		Groups:   batch.Groups,
		Items:    items,
		HasVault: batch.HasVault,
	}, nil
}

// executeImporter 使用统一事务化落库管道执行导入。
//
// 事务一致性设计：
//   - 解析、策略校验在事务外提前完成；
//   - 资产加载、分组校验/加载与全部资产/分组写入在同一个 dbutil.WithTransaction 内执行，
//     任何批次级错误（目标分组不存在、分组查询失败等）都会整批回滚，不留半导入状态；
//   - 已有资产更新走 asset_svc.Asset().UpdateWithinTransaction，待事务成功提交后统一调用
//     asset_svc.Asset().Invalidate 失效连接池缓存（避免回滚误失效、也不重复触发）。
func executeImporter(ctx context.Context, imp Importer, files []SourceFile, selectedIndexes []int, opts ImportOptions) (*ImportResult, error) {
	desc := imp.Descriptor()
	if err := validateSourceFiles(desc, files); err != nil {
		return nil, err
	}
	policy, err := resolveConflictPolicy(opts)
	if err != nil {
		return nil, err
	}
	if opts.TargetGroupID < 0 {
		return nil, fmt.Errorf("目标分组 ID 无效: %d", opts.TargetGroupID)
	}

	batch, err := imp.Parse(files, ParseOptions{Passphrase: opts.Passphrase})
	if err != nil {
		return nil, err
	}
	if batch == nil || batch.target == nil {
		return nil, fmt.Errorf("导入源 %s 返回了无效的解析结果", desc.ID)
	}

	selectedSet := make(map[int]bool, len(selectedIndexes))
	for _, idx := range selectedIndexes {
		selectedSet[idx] = true
	}

	selected := make([]ParsedEntry, 0, len(selectedIndexes))
	for _, entry := range batch.Entries {
		if selectedSet[entry.Index] {
			selected = append(selected, entry)
		}
	}

	result := &ImportResult{Total: len(selected)}
	if len(selected) == 0 {
		return result, nil
	}

	updatedSet := make(map[int64]bool)
	var updatedOrder []int64
	markUpdated := func(id int64) {
		if id <= 0 || updatedSet[id] {
			return
		}
		updatedSet[id] = true
		updatedOrder = append(updatedOrder, id)
	}

	err = dbutil.WithTransaction(ctx, func(txCtx context.Context) error {
		existingIdx, err := batch.target.LoadExisting(txCtx)
		if err != nil {
			return err
		}

		// 预判是否需要读取分组（避免无分组来源或全跳过导入不必要地访问 group_svc），
		// 同时保证在写入任何资产之前完成分组列表查询与 TargetGroupID 存在性校验，消除半导入风险。
		var groupCache map[string]int64
		if batchNeedsGroupLookup(selected, existingIdx, batch.target, policy, opts.TargetGroupID) {
			existingGroups, err := group_svc.Group().List(txCtx)
			if err != nil {
				return fmt.Errorf("查询已有分组失败: %w", err)
			}
			if opts.TargetGroupID > 0 {
				if !groupExists(existingGroups, opts.TargetGroupID) {
					return fmt.Errorf("目标分组不存在: %d", opts.TargetGroupID)
				}
			}
			groupCache = buildGroupCache(existingGroups)
		}

		refNameToID := make(map[string]int64, len(selected))
		writtenAssets := make(map[int64]*asset_entity.Asset, len(selected))
		var pendingRefs []pendingReference

		for i := range selected {
			entry := &selected[i]
			if entry.Reason != "" {
				result.addFailed(entry.Name, entry.Reason)
				continue
			}

			dupKey := batch.target.DedupKey(entry)
			existingAsset := existingIdx.byKey[dupKey]

			if existingAsset != nil && policy == ConflictPolicySkip {
				// 跳过的条目对应的已有资产仍是同批引用（如 ProxyJump 别名）的真实目标，
				// 不登记的话回填会退回按名字匹配，可能链到同名的无关资产。
				if entry.RefName != "" {
					if _, exists := refNameToID[entry.RefName]; !exists {
						refNameToID[entry.RefName] = existingAsset.ID
					}
				}
				result.addSkipped(entry.Name)
				continue
			}

			// 先做密码加密等准备工作，失败时不创建孤立分组、不落半成品资产
			if err := batch.target.PrepareEntry(entry); err != nil {
				result.addFailed(entry.Name, err.Error())
				continue
			}

			groupID := opts.TargetGroupID
			if len(entry.GroupPath) > 0 {
				groupID, err = ensureGroupPathSegments(txCtx, opts.TargetGroupID, entry.GroupPath, groupCache)
				if err != nil {
					result.addFailed(entry.Name, fmt.Sprintf("创建分组失败: %v", err))
					continue
				}
			}

			if existingAsset != nil && policy == ConflictPolicyOverwrite {
				candidate := *existingAsset
				if err := batch.target.MergeOverwrite(&candidate, entry, entry.Name, groupID); err != nil {
					result.addFailed(entry.Name, err.Error())
					continue
				}
				if err := asset_svc.Asset().UpdateWithinTransaction(txCtx, &candidate); err != nil {
					result.addFailed(entry.Name, fmt.Sprintf("更新资产失败: %v", err))
					continue
				}
				*existingAsset = candidate
				markUpdated(existingAsset.ID)
				writtenAssets[existingAsset.ID] = existingAsset
				existingIdx.usedNames[existingAsset.Name] = true
				if entry.RefName != "" {
					refNameToID[entry.RefName] = existingAsset.ID
				}
				if entry.JumpHostRef != "" {
					pendingRefs = append(pendingRefs, pendingReference{
						assetID:     existingAsset.ID,
						jumpHostRef: entry.JumpHostRef,
						wasExisting: true,
					})
				}
				result.addImported(existingAsset.Name, existingAsset.ID)
				continue
			}

			// 新建资产（无冲突，或冲突策略为 duplicate 时自动追加去重后缀作为副本插入）
			assetName := entry.Name
			if existingAsset != nil && policy == ConflictPolicyDuplicate {
				assetName = nextDuplicateName(entry.Name, existingIdx.usedNames)
			}

			asset, err := batch.target.BuildNewAsset(entry, assetName, groupID)
			if err != nil {
				result.addFailed(assetName, err.Error())
				continue
			}
			if err := asset_svc.Asset().Create(txCtx, asset); err != nil {
				result.addFailed(assetName, fmt.Sprintf("创建资产失败: %v", err))
				continue
			}

			// duplicate 模式下保持 existingIdx.byKey 指向原资产，使同批后续相同连接同样生成副本
			if existingAsset == nil && dupKey != "" {
				existingIdx.byKey[dupKey] = asset
			}
			existingIdx.usedNames[asset.Name] = true
			writtenAssets[asset.ID] = asset
			if entry.RefName != "" {
				if _, exists := refNameToID[entry.RefName]; !exists {
					refNameToID[entry.RefName] = asset.ID
				}
			}
			if entry.JumpHostRef != "" {
				pendingRefs = append(pendingRefs, pendingReference{
					assetID:     asset.ID,
					jumpHostRef: entry.JumpHostRef,
					wasExisting: false,
				})
			}
			result.addImported(asset.Name, asset.ID)
		}

		// 第二轮：回填跨资产引用（如 SSH JumpHost）
		if len(pendingRefs) > 0 {
			updatedIDs, err := batch.target.ResolveReferences(txCtx, existingIdx.all, refNameToID, writtenAssets, pendingRefs)
			if err != nil {
				return err
			}
			for _, id := range updatedIDs {
				markUpdated(id)
			}
		}

		return nil
	})
	if err != nil {
		return nil, err
	}

	// 事务成功提交后再通知连接池失效，避免回滚时误清缓存，也不重复调用 assetconn.InvalidateAsset
	for _, id := range updatedOrder {
		asset_svc.Asset().Invalidate(ctx, id)
	}

	return result, nil
}

func batchNeedsGroupLookup(selected []ParsedEntry, existingIdx *existingAssetIndex, target importTarget, policy string, targetGroupID int64) bool {
	if targetGroupID > 0 {
		return true
	}
	for i := range selected {
		entry := &selected[i]
		if entry.Reason != "" || len(entry.GroupPath) == 0 {
			continue
		}
		dupKey := target.DedupKey(entry)
		if existingIdx.byKey[dupKey] != nil && policy == ConflictPolicySkip {
			continue
		}
		return true
	}
	return false
}

func groupExists(groups []*group_entity.Group, id int64) bool {
	for _, g := range groups {
		if g.ID == id {
			return true
		}
	}
	return false
}

func nextDuplicateName(baseName string, usedNames map[string]bool) string {
	for n := 2; ; n++ {
		candidate := fmt.Sprintf("%s (%d)", baseName, n)
		if !usedNames[candidate] {
			return candidate
		}
	}
}

func groupCacheKey(parentID int64, name string) string {
	return fmt.Sprintf("%d/%s", parentID, name)
}

func buildGroupCache(groups []*group_entity.Group) map[string]int64 {
	cache := make(map[string]int64, len(groups))
	for _, g := range groups {
		cache[groupCacheKey(g.ParentID, g.Name)] = g.ID
	}
	return cache
}

func ensureGroupPathSegments(ctx context.Context, rootParentID int64, segments []string, cache map[string]int64) (int64, error) {
	parentID := rootParentID
	for _, part := range segments {
		name := strings.TrimSpace(part)
		if name == "" {
			continue
		}
		id, err := ensureGroupByParent(ctx, parentID, name, cache)
		if err != nil {
			return 0, err
		}
		parentID = id
	}
	return parentID, nil
}

func ensureGroupByParent(ctx context.Context, parentID int64, name string, cache map[string]int64) (int64, error) {
	key := groupCacheKey(parentID, name)
	if id, ok := cache[key]; ok {
		return id, nil
	}
	group := &group_entity.Group{
		Name:     name,
		ParentID: parentID,
		Icon:     "folder",
	}
	if err := group_svc.Group().Create(ctx, group); err != nil {
		return 0, err
	}
	cache[key] = group.ID
	return group.ID, nil
}

func appendWarning(existing, extra string) string {
	extra = strings.TrimSpace(extra)
	if extra == "" {
		return existing
	}
	if existing == "" {
		return extra
	}
	return existing + "；" + extra
}
