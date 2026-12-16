package localfs

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/service/localfs_svc"
)

func newTestLocalFS(t *testing.T) *LocalFS {
	t.Helper()
	b := New(context.Background())
	b.Startup(context.Background())
	return b
}

func TestLocalFSHomeDirReturnsUserHome(t *testing.T) {
	homeKey := "HOME"
	if runtime.GOOS == "windows" {
		homeKey = "USERPROFILE"
	}
	home := t.TempDir()
	t.Setenv(homeKey, home)

	got, err := newTestLocalFS(t).HomeDir()
	require.NoError(t, err)
	assert.Equal(t, home, got)

	t.Setenv(homeKey, "")
	_, err = newTestLocalFS(t).HomeDir()
	require.Error(t, err, "主目录不可用时必须上抛错误，不能兜底")
}

func TestLocalFSRejectsNonAbsolutePathsAtBoundary(t *testing.T) {
	b := newTestLocalFS(t)
	_, err := b.ListDir("relative")
	require.Error(t, err)
	_, err = b.ListDir("")
	require.Error(t, err)
	require.Error(t, b.Mkdir("relative"))
	require.Error(t, b.CreateFile("relative"))
	require.Error(t, b.Rename("relative", "/tmp/x"))
	require.Error(t, b.Rename("/tmp/x", "relative"))
	require.Error(t, b.Copy("relative", "/tmp/x"))
	require.Error(t, b.Copy("/tmp/x", "relative"))
	require.Error(t, b.Move("relative", "/tmp/x"))
	require.Error(t, b.Move("/tmp/x", "relative"))
	_, err = b.Properties("relative")
	require.Error(t, err)
	require.Error(t, b.ApplyPermissions(localfs_svc.PermissionApplyRequest{Path: "relative"}))
	require.Error(t, b.OpenDefault("relative"))
	require.Error(t, b.OpenDefault(""))
	require.Error(t, b.Reveal("relative"))
	require.Error(t, b.Reveal(""))
}

func TestLocalFSTrashReportsPerItemResults(t *testing.T) {
	b := newTestLocalFS(t)
	missing := filepath.Join(t.TempDir(), "not-found.txt")

	got := b.Trash([]string{"relative/a", "", missing})
	require.Len(t, got, 3)
	assert.Equal(t, "relative/a", got[0].Path)
	assert.NotEmpty(t, got[0].Error)
	assert.Equal(t, "", got[1].Path)
	assert.NotEmpty(t, got[1].Error)
	assert.Equal(t, missing, got[2].Path)
	assert.NotEmpty(t, got[2].Error)
}

func TestLocalFSStatTargetsReportsInvalidPathPerItem(t *testing.T) {
	b := newTestLocalFS(t)
	root := t.TempDir()
	file := filepath.Join(root, "a.txt")
	require.NoError(t, os.WriteFile(file, []byte("abc"), 0o600))

	got, err := b.StatTargets([]string{file, "relative/path", ""})
	require.NoError(t, err)
	require.Len(t, got, 3)
	assert.True(t, got[0].Exists)
	assert.Empty(t, got[0].Error)
	assert.False(t, got[1].Exists)
	assert.NotEmpty(t, got[1].Error)
	assert.False(t, got[2].Exists)
	assert.NotEmpty(t, got[2].Error)
}

func TestLocalFSFileOperationsThroughBinder(t *testing.T) {
	b := newTestLocalFS(t)
	root := t.TempDir()

	entries, err := b.ListDir(root)
	require.NoError(t, err)
	assert.Empty(t, entries)

	dir := filepath.Join(root, "dir")
	require.NoError(t, b.Mkdir(dir))
	file := filepath.Join(root, "a.txt")
	require.NoError(t, b.CreateFile(file))
	require.NoError(t, os.WriteFile(file, []byte("hello"), 0o600))

	renamed := filepath.Join(root, "b.txt")
	require.NoError(t, b.Rename(file, renamed))
	require.Error(t, b.Rename(renamed, renamed), "重命名到已存在名称必须报错")

	copied := filepath.Join(dir, "b.txt")
	require.NoError(t, b.Copy(renamed, copied))
	moved := filepath.Join(dir, "c.txt")
	require.NoError(t, b.Move(copied, moved))
	data, err := os.ReadFile(filepath.Clean(moved))
	require.NoError(t, err)
	assert.Equal(t, "hello", string(data))

	stats, err := b.StatTargets([]string{renamed, filepath.Join(root, "new.txt")})
	require.NoError(t, err)
	require.Len(t, stats, 2)
	assert.True(t, stats[0].Exists)
	assert.Equal(t, filepath.Join(root, "b_copy.txt"), stats[0].KeepBothPath)
	assert.False(t, stats[1].Exists)

	props, err := b.Properties(dir)
	require.NoError(t, err)
	assert.True(t, props.IsDir)
	assert.Equal(t, int64(1), props.ChildCount)
	assert.Equal(t, int64(5), props.Size)

	caps := b.Capabilities()
	assert.NotNil(t, caps)
}
