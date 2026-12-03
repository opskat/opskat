package migrations

import (
	"github.com/go-gormigrate/gormigrate/v2"
	"gorm.io/gorm"
)

func migration202612030001() *gormigrate.Migration {
	return &gormigrate.Migration{
		ID: "202612030001",
		Migrate: func(tx *gorm.DB) error {
			if !tx.Migrator().HasColumn("ai_providers", "models") {
				if err := tx.Exec("ALTER TABLE ai_providers ADD COLUMN models TEXT DEFAULT ''").Error; err != nil {
					return err
				}
			}

			if !tx.Migrator().HasColumn("conversations", "reasoning_effort") {
				if err := tx.Exec("ALTER TABLE conversations ADD COLUMN reasoning_effort VARCHAR(20) DEFAULT ''").Error; err != nil {
					return err
				}
			}

			return nil
		},
	}
}
