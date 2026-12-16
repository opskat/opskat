//go:build darwin

package localfs_svc

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDarwinTrashMovesToSystemTrash(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "opskat-trash-test.txt")
	require.NoError(t, os.WriteFile(file, []byte("darwin-trash"), 0o600))

	trashedPath, err := trashPath(file)
	require.NoError(t, err)
	require.NotEmpty(t, trashedPath)
	t.Cleanup(func() {
		_ = os.RemoveAll(trashedPath)
	})

	_, err = os.Lstat(file)
	assert.True(t, os.IsNotExist(err), "原路径移入废纸篓后不应再存在")

	data, err := os.ReadFile(filepath.Clean(trashedPath))
	require.NoError(t, err, "返回的废纸篓路径必须存在")
	assert.Equal(t, "darwin-trash", string(data))
}

func TestDarwinTrashBatchReportsPerItemResults(t *testing.T) {
	root := t.TempDir()
	good := filepath.Join(root, "opskat-batch-trash-test.txt")
	missing := filepath.Join(root, "missing.txt")
	require.NoError(t, os.WriteFile(good, []byte("opskat-batch-ok"), 0o600))

	// 验证单项失败不中断后续项。
	results := New().Trash([]string{missing, good})
	require.Len(t, results, 2)
	assert.Equal(t, missing, results[0].Path)
	assert.NotEmpty(t, results[0].Error)
	assert.Equal(t, good, results[1].Path)
	assert.Empty(t, results[1].Error)

	_, err := os.Lstat(good)
	assert.True(t, os.IsNotExist(err))

	// 清理废纸篓中的测试文件，避免污染用户废纸篓。
	if home, err := os.UserHomeDir(); err == nil {
		matches, _ := filepath.Glob(filepath.Join(home, ".Trash", "opskat-batch-trash-test*.txt"))
		for _, m := range matches {
			if data, readErr := os.ReadFile(filepath.Clean(m)); readErr == nil && string(data) == "opskat-batch-ok" {
				_ = os.Remove(m)
			}
		}
	}
}
