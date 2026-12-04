package command

import (
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/opskat/opskat/migrations"
)

// migratedDBTemplate is a database file with the whole migration chain applied,
// built once per test binary.
//
// The command tests that go through the real repositories need the schema, and
// running every migration on a fresh file costs about 1.4s — 25 tests in this
// package do it, which is most of the package's wall clock. The schema is the
// same for all of them; only the rows differ, so each test gets a copy.
var migratedDBTemplate string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "opsctl-command-schema-*")
	if err != nil {
		panic("create schema template dir: " + err.Error())
	}
	gdb, err := gorm.Open(sqlite.Open(filepath.Join(dir, "opskat.db")), &gorm.Config{})
	if err != nil {
		panic("open schema template db: " + err.Error())
	}
	if err := migrations.RunMigrations(gdb, dir); err != nil {
		panic("migrate schema template: " + err.Error())
	}
	if sqlDB, err := gdb.DB(); err == nil {
		_ = sqlDB.Close()
	}
	migratedDBTemplate = filepath.Join(dir, "opskat.db")

	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

// copyMigratedDB gives a test its own database with the migrated schema at dst.
func copyMigratedDB(t *testing.T, dst string) {
	t.Helper()
	src, err := os.Open(migratedDBTemplate) //nolint:gosec // the package's own template
	require.NoError(t, err)
	defer func() { _ = src.Close() }()
	out, err := os.Create(dst) //nolint:gosec // the test's own temp dir
	require.NoError(t, err)
	_, err = io.Copy(out, src)
	require.NoError(t, err)
	require.NoError(t, out.Close())
}
