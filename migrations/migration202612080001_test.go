package migrations

import (
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestAuditFacetIndexMigration_CreatesCoveringIndexAndIsRepeatable(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:audit_facet_idx?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.Exec(`CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, tool_name VARCHAR(100) NOT NULL, decision_source VARCHAR(30), createtime INTEGER NOT NULL)`).Error)
	require.NoError(t, db.Exec(`INSERT INTO audit_logs (tool_name, decision_source, createtime) VALUES ('exec', 'policy_allow', 1)`).Error)

	m := migration202612080001()
	require.NoError(t, m.Migrate(db))
	require.NoError(t, m.Migrate(db))

	var cols []string
	require.NoError(t, db.Raw(`SELECT name FROM pragma_index_info('idx_audit_createtime_tool_source') ORDER BY seqno`).Scan(&cols).Error)
	assert.Equal(t, []string{"createtime", "tool_name", "decision_source"}, cols)
	var stat int
	require.NoError(t, db.Raw(`SELECT COUNT(*) FROM sqlite_stat1 WHERE idx = 'idx_audit_createtime_tool_source'`).Scan(&stat).Error)
	assert.Positive(t, stat, "ANALYZE must leave statistics for the new index")
}
