package system

import (
	"path/filepath"
	"testing"

	"github.com/cago-frame/cago/database/db"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/model/entity/audit_entity"
	"github.com/opskat/opskat/internal/repository/audit_repo"
	"github.com/opskat/opskat/internal/service/audit_svc"
	"github.com/opskat/opskat/migrations"
)

// 翻页时前端带 skip_total：结果里不带总数（而不是给一个 0 冒充总数），这一页照常返回。
func TestListAuditLogsOmitsTotalWhenSkipped(t *testing.T) {
	dataDir := t.TempDir()
	gdb, err := gorm.Open(sqlite.Open(filepath.Join(dataDir, "opskat.db")), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, migrations.RunMigrations(gdb, dataDir))
	sqlDB, err := gdb.DB()
	require.NoError(t, err)
	prevRepo := audit_repo.Audit()
	db.SetDefault(gdb)
	audit_repo.RegisterAudit(audit_repo.NewAudit())
	t.Cleanup(func() {
		audit_repo.RegisterAudit(prevRepo)
		require.NoError(t, sqlDB.Close())
	})
	for i := int64(1); i <= 5; i++ {
		require.NoError(t, audit_repo.Audit().Create(t.Context(), &audit_entity.AuditLog{Source: "ai", ToolName: "exec", Createtime: i}))
	}
	s := &System{ctx: t.Context(), lang: "zh-cn"}

	counted, err := s.ListAuditLogs(audit_svc.Query{Offset: 2, Limit: 2})
	require.NoError(t, err)
	require.NotNil(t, counted.Total)
	require.EqualValues(t, 5, *counted.Total)

	skipped, err := s.ListAuditLogs(audit_svc.Query{Offset: 2, Limit: 2, SkipTotal: true})
	require.NoError(t, err)
	require.Nil(t, skipped.Total)
	require.Equal(t, counted.Items, skipped.Items)
}
