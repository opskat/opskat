package migrations

import (
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/model/entity/conversation_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
)

func TestMigration202612030002_RepeatableAndReadWrite(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:migration202612030002_repeatable?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.Exec(`
		CREATE TABLE conversations (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title VARCHAR(255),
			provider_type VARCHAR(50) NOT NULL,
			model VARCHAR(100),
			provider_id INTEGER DEFAULT 0,
			reasoning_effort VARCHAR(20) DEFAULT '',
			session_data TEXT,
			external_session_id VARCHAR(64) DEFAULT '',
			work_dir VARCHAR(500),
			status INTEGER DEFAULT 1,
			createtime INTEGER,
			updatetime INTEGER
		)
	`).Error)

	// 预先插入存量老会话，验证加列后默认空串且不破坏存量行。
	require.NoError(t, db.Exec(`INSERT INTO conversations (title, provider_type, model, provider_id, status) VALUES ('old', 'openai', 'gpt-4o', 1, 1)`).Error)

	m := migration202612030002()
	require.NoError(t, m.Migrate(db), "首次执行")
	require.NoError(t, m.Migrate(db), "重复执行不能报错")

	assert.True(t, db.Migrator().HasColumn("conversations", "permission_mode"))

	var legacyMode string
	require.NoError(t, db.Raw(`SELECT permission_mode FROM conversations WHERE title = 'old'`).Scan(&legacyMode).Error)
	assert.Equal(t, "", legacyMode)

	require.NoError(t, db.Exec(
		`INSERT INTO conversations (title, provider_type, model, provider_id, permission_mode, status) VALUES ('assisted-conv', 'openai', 'gpt-4.1', 1, ?, 1)`,
		policy.SessionPermissionModeAssisted,
	).Error)

	var gotMode string
	require.NoError(t, db.Raw(`SELECT permission_mode FROM conversations WHERE title = 'assisted-conv'`).Scan(&gotMode).Error)
	assert.Equal(t, policy.SessionPermissionModeAssisted, gotMode)
}

func TestMigration202612030002_RegisteredInRunMigrations(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:migration202612030002_full?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)

	require.NoError(t, RunMigrations(db, t.TempDir()))
	assert.True(t, db.Migrator().HasColumn("conversations", "permission_mode"))

	conv := &conversation_entity.Conversation{
		Title:          "entity-roundtrip",
		ProviderType:   "openai",
		Model:          "gpt-4.1",
		ProviderID:     1,
		PermissionMode: policy.SessionPermissionModeAssisted,
		Status:         conversation_entity.StatusActive,
	}
	require.NoError(t, db.Create(conv).Error)

	var got conversation_entity.Conversation
	require.NoError(t, db.First(&got, conv.ID).Error)
	assert.Equal(t, policy.SessionPermissionModeAssisted, got.PermissionMode)
}
