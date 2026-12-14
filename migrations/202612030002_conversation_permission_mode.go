package migrations

import (
	"github.com/go-gormigrate/gormigrate/v2"
	"gorm.io/gorm"
)

func migration202612030002() *gormigrate.Migration {
	return &gormigrate.Migration{
		ID: "202612030002",
		Migrate: func(tx *gorm.DB) error {
			if !tx.Migrator().HasColumn("conversations", "permission_mode") {
				if err := tx.Exec("ALTER TABLE conversations ADD COLUMN permission_mode VARCHAR(20) DEFAULT ''").Error; err != nil {
					return err
				}
			}
			return nil
		},
	}
}
