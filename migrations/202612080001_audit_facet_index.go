package migrations

import (
	"github.com/go-gormigrate/gormigrate/v2"
	"gorm.io/gorm"
)

// migration202612080001 给 audit_logs 建 (createtime, tool_name, decision_source) 覆盖索引，
// 并 ANALYZE 让规划器拿到它的统计。审计页筛选项（audit_repo Facets）按工具名与决策来源分组：
// 原先没有索引带这两列，时间窗内要逐行回表，"全部时间"则整表扫描（大表上是几秒）；
// 有了它只读索引。归属方：审计（audit_repo）。可重复执行（IF NOT EXISTS）。
//
// idx_audit_createtime 虽是它的前缀，仍保留：去掉后起止都给定的时间窗（审计页自定义时间
// 范围）上 List 的 COUNT 与取页会改走 idx_audit_source_createtime 的 ANY(source) 跳跃扫描。
func migration202612080001() *gormigrate.Migration {
	return &gormigrate.Migration{
		ID: "202612080001",
		Migrate: func(tx *gorm.DB) error {
			for _, stmt := range []string{
				`CREATE INDEX IF NOT EXISTS idx_audit_createtime_tool_source ON audit_logs (createtime, tool_name, decision_source)`,
				`ANALYZE audit_logs`,
			} {
				if err := tx.Exec(stmt).Error; err != nil {
					return err
				}
			}
			return nil
		},
	}
}
