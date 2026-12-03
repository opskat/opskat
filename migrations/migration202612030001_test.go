package migrations

import (
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/model/entity/conversation_entity"
)

// 迁移跑在用户已有的库上，且 gormigrate 的记账表可能因为回滚/手工修库而丢失，
// 所以同一条迁移必须能重复执行而不报错，且新增列能直接被实体读写。
func TestMigration202612030001_RepeatableAndReadWrite(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:migration202612030001_repeatable?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.Exec(`
		CREATE TABLE ai_providers (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name VARCHAR(100) NOT NULL,
			type VARCHAR(50) NOT NULL,
			api_base VARCHAR(500) NOT NULL,
			api_key TEXT,
			model VARCHAR(100),
			max_output_tokens INTEGER DEFAULT 0,
			context_window INTEGER DEFAULT 0,
			reasoning_enabled INTEGER DEFAULT 0,
			reasoning_effort VARCHAR(20) DEFAULT '',
			extra_headers TEXT DEFAULT '',
			is_active INTEGER DEFAULT 0,
			createtime INTEGER,
			updatetime INTEGER
		)
	`).Error)
	require.NoError(t, db.Exec(`
		CREATE TABLE conversations (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title VARCHAR(255),
			provider_type VARCHAR(50) NOT NULL,
			model VARCHAR(100),
			provider_id INTEGER DEFAULT 0,
			session_data TEXT,
			external_session_id VARCHAR(64) DEFAULT '',
			work_dir VARCHAR(500),
			status INTEGER DEFAULT 1,
			createtime INTEGER,
			updatetime INTEGER
		)
	`).Error)

	// 预先插入老数据，验证加列后默认值空串且不破坏存量行。
	require.NoError(t, db.Exec(`INSERT INTO ai_providers (name, type, api_base, model) VALUES ('legacy', 'openai', 'https://api.openai.com/v1', 'gpt-4o')`).Error)
	require.NoError(t, db.Exec(`INSERT INTO conversations (title, provider_type, model, provider_id, status) VALUES ('old', 'openai', 'gpt-4o', 1, 1)`).Error)

	m := migration202612030001()
	require.NoError(t, m.Migrate(db), "首次执行")
	require.NoError(t, m.Migrate(db), "重复执行不能报错")

	assert.True(t, db.Migrator().HasColumn("ai_providers", "models"))
	assert.True(t, db.Migrator().HasColumn("conversations", "reasoning_effort"))

	// 校验存量行回读默认值
	var legacyProvider ai_provider_entity.AIProvider
	require.NoError(t, db.Where("name = ?", "legacy").First(&legacyProvider).Error)
	assert.Equal(t, "", legacyProvider.Models)
	resolvedLegacy, err := legacyProvider.ResolvedModels()
	require.NoError(t, err)
	assert.Equal(t, []ai_provider_entity.ProviderModel{{ID: "gpt-4o"}}, resolvedLegacy)

	var legacyConv conversation_entity.Conversation
	require.NoError(t, db.Where("title = ?", "old").First(&legacyConv).Error)
	assert.Equal(t, "", legacyConv.ReasoningEffort)

	// 写入与回读新列
	wantModels := []ai_provider_entity.ProviderModel{
		{ID: "gpt-4.1", MaxOutputTokens: 16384, ContextWindow: 1000000},
		{ID: "o3", MaxOutputTokens: 32768, ContextWindow: 200000},
	}
	p := &ai_provider_entity.AIProvider{
		Name:    "multi",
		Type:    "openai_responses",
		APIBase: "https://api.openai.com/v1",
		Model:   "gpt-4.1",
	}
	require.NoError(t, p.SetModels(wantModels))
	require.NoError(t, db.Create(p).Error)

	var gotProvider ai_provider_entity.AIProvider
	require.NoError(t, db.First(&gotProvider, p.ID).Error)
	gotModels, err := gotProvider.GetModels()
	require.NoError(t, err)
	assert.Equal(t, wantModels, gotModels)

	conv := &conversation_entity.Conversation{
		Title:           "reasoning-conv",
		ProviderType:    "anthropic",
		Model:           "claude-opus-4-6",
		ProviderID:      p.ID,
		ReasoningEffort: "high",
		Status:          conversation_entity.StatusActive,
	}
	require.NoError(t, db.Select("Title", "ProviderType", "Model", "ProviderID", "ReasoningEffort", "Status").Create(conv).Error)

	var gotConv conversation_entity.Conversation
	require.NoError(t, db.First(&gotConv, conv.ID).Error)
	assert.Equal(t, "high", gotConv.ReasoningEffort)
}

func TestMigration202612030001_RegisteredInRunMigrations(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:migration202612030001_full?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)

	require.NoError(t, RunMigrations(db, t.TempDir()))
	assert.True(t, db.Migrator().HasColumn("ai_providers", "models"))
	assert.True(t, db.Migrator().HasColumn("conversations", "reasoning_effort"))
}
