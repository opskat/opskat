package audit_repo

import (
	"cmp"
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/opskat/opskat/internal/model/entity/audit_entity"

	"github.com/cago-frame/cago/database/db"
	"gorm.io/gorm"
)

// SessionInfo 会话摘要信息
type SessionInfo struct {
	SessionID string `json:"session_id"`
	FirstTime int64  `json:"first_time"`
	LastTime  int64  `json:"last_time"`
	Count     int64  `json:"count"`
}

// AuditRepo 审计日志数据访问接口
type AuditRepo interface {
	Create(ctx context.Context, log *audit_entity.AuditLog) error
	List(ctx context.Context, opts ListOptions) ([]*audit_entity.AuditLog, int64, error)
	ListSessions(ctx context.Context, startTime int64) ([]SessionInfo, error)
	// Facets 返回时间范围内实际出现过的工具名与决策来源，供筛选项使用
	Facets(ctx context.Context, startTime, endTime int64) (*Facets, error)
}

// ListOptions 列表查询选项；零值字段表示不按该维度过滤
type ListOptions struct {
	Source         string
	ToolName       string
	AssetIDs       []int64 // 任一资产命中即可
	ConversationID int64
	SessionID      string
	// Keyword 对命令与资产名做不区分大小写的子串匹配，% _ 等按字面匹配
	Keyword  string
	Success  *bool
	Decision string // "allow" | "deny"
	// DecisionSources 命中其中任一决策来源；可含空串（表示无决策来源）
	DecisionSources []string
	StartTime       int64 // unix timestamp, 0 表示不限制
	EndTime         int64 // unix timestamp, 0 表示不限制
	Offset          int
	Limit           int
	// SkipTotal 只取这一页、不计数（返回的总数恒为 0）：调用方已有同一组筛选条件的总数，
	// 翻页或改页大小时不必再统计一遍。零值照常计数。
	SkipTotal bool
}

// Facets 筛选项的候选值
type Facets struct {
	ToolNames       []string // 按出现次数降序、同数按名称；不含空工具名
	DecisionSources []string // 去重后按字典序；NULL 归为空串
}

var defaultAudit AuditRepo

// Audit 获取 AuditRepo 实例
func Audit() AuditRepo {
	return defaultAudit
}

// RegisterAudit 注册 AuditRepo 实现
func RegisterAudit(i AuditRepo) {
	defaultAudit = i
}

// auditRepo 默认实现
type auditRepo struct{}

// NewAudit 创建默认实现
func NewAudit() AuditRepo {
	return &auditRepo{}
}

func (r *auditRepo) Create(ctx context.Context, log *audit_entity.AuditLog) error {
	return db.Ctx(ctx).Create(log).Error
}

func (r *auditRepo) List(ctx context.Context, opts ListOptions) ([]*audit_entity.AuditLog, int64, error) {
	var logs []*audit_entity.AuditLog
	var total int64

	query := db.Ctx(ctx).Model(&audit_entity.AuditLog{})
	if opts.Source != "" {
		query = query.Where("source = ?", opts.Source)
	}
	if opts.ToolName != "" {
		query = query.Where("tool_name = ?", opts.ToolName)
	}
	if len(opts.AssetIDs) > 0 {
		query = query.Where("asset_id IN ?", opts.AssetIDs)
	}
	if opts.ConversationID > 0 {
		query = query.Where("conversation_id = ?", opts.ConversationID)
	}
	if opts.SessionID != "" {
		query = query.Where("session_id = ?", opts.SessionID)
	}
	if opts.Keyword != "" {
		like := "%" + escapeLike(opts.Keyword) + "%"
		query = query.Where(`(command LIKE ? ESCAPE '\' OR asset_name LIKE ? ESCAPE '\')`, like, like)
	}
	if opts.Success != nil {
		success := 0
		if *opts.Success {
			success = 1
		}
		query = query.Where("success = ?", success)
	}
	if opts.Decision != "" {
		query = query.Where("decision = ?", opts.Decision)
	}
	if len(opts.DecisionSources) > 0 {
		query = query.Where("COALESCE(decision_source, '') IN ?", opts.DecisionSources)
	}
	query = withTimeRange(query, opts.StartTime, opts.EndTime)

	if !opts.SkipTotal {
		if err := query.Count(&total).Error; err != nil {
			return nil, 0, err
		}
	}

	if opts.Limit > 0 {
		query = query.Limit(opts.Limit)
	}
	if opts.Offset > 0 {
		query = query.Offset(opts.Offset)
	}

	if err := query.Order("id DESC").Find(&logs).Error; err != nil {
		return nil, 0, err
	}
	return logs, total, nil
}

func (r *auditRepo) ListSessions(ctx context.Context, startTime int64) ([]SessionInfo, error) {
	var sessions []SessionInfo
	query := db.Ctx(ctx).Model(&audit_entity.AuditLog{}).
		Select("session_id, MIN(createtime) as first_time, MAX(createtime) as last_time, COUNT(*) as count").
		Where("session_id != ''")
	if startTime > 0 {
		query = query.Where("createtime >= ?", startTime)
	}
	if err := query.Group("session_id").Order("last_time DESC").Find(&sessions).Error; err != nil {
		return nil, err
	}
	return sessions, nil
}

// Facets 在时间范围内对工具名与决策来源去重。按 (工具名, 决策来源) 分组只读一遍
// idx_audit_createtime_tool_source，不回表；工具的出现次数在这里跨决策来源合计。
//
// 索引用 INDEXED BY 指定：它是唯一带这两列的索引，任何时间窗下都不会比别的计划差；而起止
// 都给定的时间窗上，规划器按 sqlite_stat4 的估算会改走 idx_audit_source_createtime 的
// ANY(source) 跳跃扫描，逐行回表读整行（20 万行种子库、热缓存下 6 天窗口约多花 0.3–0.8 倍时间，
// 冷缓存时回表的随机读更贵）。
func (r *auditRepo) Facets(ctx context.Context, startTime, endTime int64) (*Facets, error) {
	// 按原始列分组（比按 COALESCE 表达式排序省一截 CPU），NULL 与空串各成一组，下面合并
	var groups []struct {
		ToolName string
		Source   string
		N        int64
	}
	query := withTimeRange(db.Ctx(ctx).Table("audit_logs INDEXED BY idx_audit_createtime_tool_source"), startTime, endTime).
		Select("tool_name, COALESCE(decision_source, '') AS source, COUNT(*) AS n").
		Group("tool_name, decision_source")
	if err := query.Scan(&groups).Error; err != nil {
		return nil, err
	}

	toolCounts := make(map[string]int64)
	sources := make(map[string]struct{})
	for _, g := range groups {
		if g.ToolName != "" {
			toolCounts[g.ToolName] += g.N
		}
		sources[g.Source] = struct{}{}
	}
	f := &Facets{
		ToolNames:       slices.AppendSeq(make([]string, 0, len(toolCounts)), maps.Keys(toolCounts)),
		DecisionSources: slices.AppendSeq(make([]string, 0, len(sources)), maps.Keys(sources)),
	}
	slices.SortFunc(f.ToolNames, func(a, b string) int {
		if c := cmp.Compare(toolCounts[b], toolCounts[a]); c != 0 {
			return c
		}
		return strings.Compare(a, b)
	})
	slices.Sort(f.DecisionSources)
	return f, nil
}

func withTimeRange(query *gorm.DB, startTime, endTime int64) *gorm.DB {
	if startTime > 0 {
		query = query.Where("createtime >= ?", startTime)
	}
	if endTime > 0 {
		query = query.Where("createtime <= ?", endTime)
	}
	return query
}

// escapeLike 转义 LIKE 通配符，配合 ESCAPE '\' 让关键字按字面匹配。
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
