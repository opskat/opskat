package localfs_svc

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestListDirDirsFirstAndReportsFields(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(root, "zeta"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(root, "a.txt"), []byte("hello"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(root, "b.txt"), []byte("x"), 0o600))
	modTime := time.Unix(1700000000, 0)
	require.NoError(t, os.Chtimes(filepath.Join(root, "a.txt"), modTime, modTime))

	entries, err := New().ListDir(root)
	require.NoError(t, err)
	require.Len(t, entries, 3)
	assert.Equal(t, []string{"zeta", "a.txt", "b.txt"}, []string{entries[0].Name, entries[1].Name, entries[2].Name})
	assert.True(t, entries[0].IsDir)
	assert.False(t, entries[1].IsDir)
	assert.Equal(t, int64(5), entries[1].Size)
	assert.Equal(t, modTime.Unix(), entries[1].ModTime)
}

func TestMkdirCreateFileAndRenameConflict(t *testing.T) {
	root := t.TempDir()
	service := New()

	dir := filepath.Join(root, "newdir")
	require.NoError(t, service.Mkdir(dir))
	info, err := os.Stat(dir)
	require.NoError(t, err)
	assert.True(t, info.IsDir())
	assert.Error(t, service.Mkdir(dir), "重复新建同名目录必须报错")

	file := filepath.Join(root, "new.txt")
	require.NoError(t, service.CreateFile(file))
	info, err = os.Stat(file)
	require.NoError(t, err)
	assert.Equal(t, int64(0), info.Size())
	assert.Error(t, service.CreateFile(file), "重复新建同名文件必须报错")

	oldPath := filepath.Join(root, "old.txt")
	taken := filepath.Join(root, "taken.txt")
	require.NoError(t, os.WriteFile(oldPath, []byte("olddata"), 0o600))
	require.NoError(t, os.WriteFile(taken, []byte("taken"), 0o600))

	err = service.Rename(oldPath, taken)
	require.Error(t, err, "新名已存在时必须报错")
	data, err := os.ReadFile(filepath.Clean(oldPath))
	require.NoError(t, err)
	assert.Equal(t, "olddata", string(data), "冲突后保持原名与原内容")
	data, err = os.ReadFile(filepath.Clean(taken))
	require.NoError(t, err)
	assert.Equal(t, "taken", string(data), "已存在的目标不得被覆盖")

	renamed := filepath.Join(root, "renamed.txt")
	require.NoError(t, service.Rename(oldPath, renamed))
	_, err = os.Stat(oldPath)
	assert.True(t, os.IsNotExist(err))
	data, err = os.ReadFile(filepath.Clean(renamed))
	require.NoError(t, err)
	assert.Equal(t, "olddata", string(data))
}

func TestRenameCaseOnlyOnCaseInsensitiveFS(t *testing.T) {
	root := t.TempDir()
	lower := filepath.Join(root, "readme.md")
	upper := filepath.Join(root, "README.md")
	require.NoError(t, os.WriteFile(lower, []byte("hello"), 0o600))

	if _, err := os.Lstat(upper); err != nil {
		t.Skip("filesystem is case-sensitive")
	}

	service := New()
	require.NoError(t, service.Rename(lower, upper), "大小写不敏感文件系统上仅改大小写重命名不应报目标已存在")

	entries, err := os.ReadDir(root)
	require.NoError(t, err)
	require.Len(t, entries, 1)
	assert.Equal(t, "README.md", entries[0].Name())
}

func TestCopyAndMoveFilesAndDirectories(t *testing.T) {
	root := t.TempDir()
	service := New()

	srcFile := filepath.Join(root, "src.txt")
	dstFile := filepath.Join(root, "dst.txt")
	require.NoError(t, os.WriteFile(srcFile, []byte("payload"), 0o600))
	require.NoError(t, service.Copy(srcFile, dstFile))
	data, err := os.ReadFile(filepath.Clean(dstFile))
	require.NoError(t, err)
	assert.Equal(t, "payload", string(data))
	info, err := os.Stat(dstFile)
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0o600), info.Mode().Perm())

	srcDir := filepath.Join(root, "srcdir")
	require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "sub"), 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(srcDir, "a.txt"), []byte("a"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(srcDir, "sub", "nested.txt"), []byte("nested"), 0o600))
	dstDir := filepath.Join(root, "dstdir")
	require.NoError(t, service.Copy(srcDir, dstDir))
	data, err = os.ReadFile(filepath.Clean(filepath.Join(dstDir, "sub", "nested.txt")))
	require.NoError(t, err)
	assert.Equal(t, "nested", string(data))

	// 复制文件到自身或把目录复制进自己的子树都必须报错，且不能截断源。
	assert.Error(t, service.Copy(srcFile, srcFile))
	data, err = os.ReadFile(filepath.Clean(srcFile))
	require.NoError(t, err)
	assert.Equal(t, "payload", string(data))
	assert.Error(t, service.Copy(srcDir, filepath.Join(srcDir, "child")))

	moveSrc := filepath.Join(root, "move.txt")
	moveDst := filepath.Join(root, "moved.txt")
	require.NoError(t, os.WriteFile(moveSrc, []byte("mv"), 0o600))
	require.NoError(t, service.Move(moveSrc, moveDst))
	_, err = os.Stat(moveSrc)
	assert.True(t, os.IsNotExist(err))
	data, err = os.ReadFile(filepath.Clean(moveDst))
	require.NoError(t, err)
	assert.Equal(t, "mv", string(data))

	moveDirSrc := filepath.Join(root, "movedir-src")
	moveDirDst := filepath.Join(root, "movedir-dst")
	require.NoError(t, os.MkdirAll(moveDirSrc, 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(moveDirSrc, "child.txt"), []byte("c"), 0o600))
	require.NoError(t, service.Move(moveDirSrc, moveDirDst))
	_, err = os.Stat(moveDirSrc)
	assert.True(t, os.IsNotExist(err))
	data, err = os.ReadFile(filepath.Clean(filepath.Join(moveDirDst, "child.txt")))
	require.NoError(t, err)
	assert.Equal(t, "c", string(data))
}

func TestStatTargetsReportsExistingWithKeepBothAndErrors(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(root, "a.txt"), []byte("abc"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(root, "a_copy.txt"), []byte("x"), 0o600))
	require.NoError(t, os.Mkdir(filepath.Join(root, "logs"), 0o700))
	file := filepath.Join(root, "a.txt")
	missing := filepath.Join(root, "new.txt")
	dir := filepath.Join(root, "logs")
	underFile := filepath.Join(root, "a.txt", "child")

	got, err := New().StatTargets([]string{file, missing, dir, underFile})
	require.NoError(t, err)
	require.Len(t, got, 4)

	assert.Equal(t, file, got[0].Path)
	assert.True(t, got[0].Exists)
	assert.False(t, got[0].IsDir)
	assert.Equal(t, int64(3), got[0].Size)
	assert.NotZero(t, got[0].ModTime)
	assert.Equal(t, filepath.Join(root, "a_copy2.txt"), got[0].KeepBothPath,
		"保留两者沿用 _copy / _copy2 命名并跳过已占用项")
	assert.Empty(t, got[0].Error)

	assert.Equal(t, missing, got[1].Path)
	assert.False(t, got[1].Exists)
	assert.Empty(t, got[1].KeepBothPath)
	assert.Empty(t, got[1].Error)

	assert.True(t, got[2].Exists)
	assert.True(t, got[2].IsDir)
	assert.Equal(t, filepath.Join(root, "logs_copy"), got[2].KeepBothPath)

	assert.False(t, got[3].Exists)
	assert.Empty(t, got[3].KeepBothPath)
	assert.NotEmpty(t, got[3].Error, "stat 失败绝不能当成空位")
}

func TestStatTargetDoesNotOfferKeepBothNameItCouldNotCheck(t *testing.T) {
	root := t.TempDir()
	existingPath := filepath.Join(root, "a.txt")
	require.NoError(t, os.WriteFile(existingPath, []byte("abc"), 0o600))
	existing, err := os.Stat(existingPath)
	require.NoError(t, err)

	got := statTarget(func(p string) (os.FileInfo, error) {
		if p == existingPath {
			return existing, nil
		}
		return nil, os.ErrPermission
	}, existingPath)

	assert.True(t, got.Exists)
	assert.Empty(t, got.KeepBothPath)
	assert.NotEmpty(t, got.Error)
}

func TestHomeDirReturnsUserHome(t *testing.T) {
	homeKey := "HOME"
	if runtime.GOOS == "windows" {
		homeKey = "USERPROFILE"
	}
	home := t.TempDir()
	t.Setenv(homeKey, home)

	got, err := New().HomeDir()
	require.NoError(t, err)
	assert.Equal(t, home, got)
}

func TestPropertiesAggregatesDirectory(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.Chmod(root, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(root, "a.txt"), []byte("abc"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(root, "b.txt"), []byte("abcd"), 0o600))
	require.NoError(t, os.Mkdir(filepath.Join(root, "sub"), 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(root, "sub", "c.txt"), []byte("abcde"), 0o600))
	modTime := time.Unix(1700000100, 0)
	require.NoError(t, os.Chtimes(root, modTime, modTime))

	props, err := New().Properties(context.Background(), root)
	require.NoError(t, err)
	assert.Equal(t, root, props.Path)
	assert.Equal(t, filepath.Base(root), props.Name)
	assert.True(t, props.IsDir)
	assert.Equal(t, int64(12), props.Size, "文件夹大小为递归合计")
	assert.Equal(t, int64(4), props.ChildCount, "包含项数递归统计")
	assert.Equal(t, modTime.Unix(), props.ModTime)
	assert.Equal(t, "0700", props.Mode)
	assert.False(t, props.Truncated)

	fileProps, err := New().Properties(context.Background(), filepath.Join(root, "a.txt"))
	require.NoError(t, err)
	assert.Equal(t, int64(3), fileProps.Size)
	assert.False(t, fileProps.IsDir)
	assert.Equal(t, int64(0), fileProps.ChildCount)
	assert.Equal(t, "0600", fileProps.Mode)
}

func TestCopyReadOnlyDirectoryAndMoveIntoSelfSubpath(t *testing.T) {
	svc := New()
	root := t.TempDir()

	// 1. Move 目录到自身子目录必须被拒绝（不依赖 OS 报错且防止跨卷回退无限递归）
	srcDir := filepath.Join(root, "parent")
	require.NoError(t, os.MkdirAll(filepath.Join(srcDir, "sub"), 0o755))
	err := svc.Move(srcDir, filepath.Join(srcDir, "sub", "moved"))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "不能把目录移动到自身或其子目录")

	// 2. Copy 只读目录（含子文件）不应因先以只读权限建目标目录而失败
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		roDir := filepath.Join(root, "ro-src")
		require.NoError(t, os.MkdirAll(roDir, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(roDir, "child.txt"), []byte("hello"), 0o644))
		require.NoError(t, os.Chmod(roDir, 0o555))
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })

		dstDir := filepath.Join(root, "ro-dst")
		t.Cleanup(func() { _ = os.Chmod(dstDir, 0o755) })
		require.NoError(t, svc.Copy(roDir, dstDir))

		got, readErr := os.ReadFile(filepath.Clean(filepath.Join(dstDir, "child.txt")))
		require.NoError(t, readErr)
		assert.Equal(t, "hello", string(got))
		info, statErr := os.Stat(dstDir)
		require.NoError(t, statErr)
		assert.Equal(t, os.FileMode(0o555), info.Mode().Perm())
	}
}
