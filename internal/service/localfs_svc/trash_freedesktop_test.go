//go:build !windows

package localfs_svc

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestFreedesktopTrashFileAndDirAndInfo(t *testing.T) {
	root := t.TempDir()
	xdg := filepath.Join(root, "xdg")
	t.Setenv("XDG_DATA_HOME", xdg)

	// 文件名含空格与中文，验证 Path 百分号编码。
	file := filepath.Join(root, "hello 世界.txt")
	require.NoError(t, os.WriteFile(file, []byte("payload"), 0o600))

	trashedFile, err := trashFreedesktop(file)
	require.NoError(t, err)
	_, err = os.Lstat(file)
	assert.True(t, os.IsNotExist(err), "原文件移入废纸篓后不应再存在")
	assert.Equal(t, filepath.Join(xdg, "Trash", "files", "hello 世界.txt"), trashedFile)
	gotData, err := os.ReadFile(filepath.Clean(trashedFile))
	require.NoError(t, err)
	assert.Equal(t, "payload", string(gotData))

	infoPath := filepath.Join(xdg, "Trash", "info", "hello 世界.txt.trashinfo")
	infoRaw, err := os.ReadFile(filepath.Clean(infoPath))
	require.NoError(t, err)
	infoText := string(infoRaw)
	assert.True(t, strings.HasPrefix(infoText, "[Trash Info]\n"))
	assert.Contains(t, infoText, "Path="+encodeTrashPath(file)+"\n")
	assert.Contains(t, infoText, "hello%20%E4%B8%96%E7%95%8C.txt")

	var dateLine string
	for _, line := range strings.Split(infoText, "\n") {
		if strings.HasPrefix(line, "DeletionDate=") {
			dateLine = strings.TrimPrefix(line, "DeletionDate=")
		}
	}
	require.NotEmpty(t, dateLine)
	_, err = time.ParseInLocation("2006-01-02T15:04:05", dateLine, time.Local)
	assert.NoError(t, err, "DeletionDate 应为本地时间 ISO8601 格式")

	// 文件夹含子文件也应完整移入 files/。
	dir := filepath.Join(root, "mydir")
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "sub"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "sub", "nested.txt"), []byte("deep"), 0o600))

	trashedDir, err := trashFreedesktop(dir)
	require.NoError(t, err)
	_, err = os.Lstat(dir)
	assert.True(t, os.IsNotExist(err))
	nestedData, err := os.ReadFile(filepath.Clean(filepath.Join(trashedDir, "sub", "nested.txt")))
	require.NoError(t, err)
	assert.Equal(t, "deep", string(nestedData))
	_, err = os.Stat(filepath.Join(xdg, "Trash", "info", "mydir.trashinfo"))
	assert.NoError(t, err)
}

func TestFreedesktopTrashDuplicateNameNumbering(t *testing.T) {
	root := t.TempDir()
	xdg := filepath.Join(root, "xdg")
	t.Setenv("XDG_DATA_HOME", xdg)

	p := filepath.Join(root, "dup.txt")
	require.NoError(t, os.WriteFile(p, []byte("v1"), 0o600))
	first, err := trashFreedesktop(p)
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(p, []byte("v2"), 0o600))
	second, err := trashFreedesktop(p)
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(p, []byte("v3"), 0o600))
	third, err := trashFreedesktop(p)
	require.NoError(t, err)

	assert.Equal(t, filepath.Join(xdg, "Trash", "files", "dup.txt"), first)
	assert.Equal(t, filepath.Join(xdg, "Trash", "files", "dup.txt.2"), second)
	assert.Equal(t, filepath.Join(xdg, "Trash", "files", "dup.txt.3"), third)

	for _, tc := range []struct {
		file string
		info string
		want string
	}{
		{first, "dup.txt.trashinfo", "v1"},
		{second, "dup.txt.2.trashinfo", "v2"},
		{third, "dup.txt.3.trashinfo", "v3"},
	} {
		data, err := os.ReadFile(tc.file)
		require.NoError(t, err)
		assert.Equal(t, tc.want, string(data))
		_, err = os.Stat(filepath.Join(xdg, "Trash", "info", tc.info))
		assert.NoError(t, err)
	}
}

func TestFreedesktopTrashUnavailableVolumeKeepsOriginalFile(t *testing.T) {
	root := t.TempDir()

	// 场景 1：XDG_DATA_HOME 指向普通文件，无法创建 Trash 目录。
	blockingFile := filepath.Join(root, "not-a-dir")
	require.NoError(t, os.WriteFile(blockingFile, []byte("x"), 0o600))
	t.Setenv("XDG_DATA_HOME", blockingFile)

	target := filepath.Join(root, "keep.txt")
	require.NoError(t, os.WriteFile(target, []byte("precious"), 0o600))

	_, err := trashFreedesktop(target)
	require.Error(t, err)
	data, err := os.ReadFile(filepath.Clean(target))
	require.NoError(t, err, "移入废纸篓失败后原文件必须保持原状")
	assert.Equal(t, "precious", string(data))

	// 场景 2：跨挂载点卷 topdir 既无合规 .Trash（非 sticky 或为符号链接），又无法创建 .Trash-$uid。
	roTop := filepath.Join(root, "ro-mount")
	subDir := filepath.Join(roTop, "data")
	require.NoError(t, os.MkdirAll(subDir, 0o755))
	// 创建一个无 sticky 位的 .Trash，规范要求忽略它。
	require.NoError(t, os.Mkdir(filepath.Join(roTop, ".Trash"), 0o755))
	// 以普通文件占位 .Trash-1000，使创建目录必然失败（不受 root 权限影响）。
	require.NoError(t, os.WriteFile(filepath.Join(roTop, ".Trash-1000"), []byte("blocker"), 0o600))
	volFile := filepath.Join(subDir, "important.txt")
	require.NoError(t, os.WriteFile(volFile, []byte("keep-me"), 0o600))

	env := freedesktopEnv{
		xdgDataHome: filepath.Join(root, "home-xdg"),
		uid:         1000,
		now:         time.Now,
		statDev: func(p string) (uint64, error) {
			if strings.HasPrefix(p, roTop) {
				return 200, nil
			}
			return 100, nil
		},
	}
	_, err = trashFreedesktopWithEnv(volFile, env)
	require.Error(t, err)
	data, err = os.ReadFile(filepath.Clean(volFile))
	require.NoError(t, err, "目标卷不可用时绝不能删除原文件")
	assert.Equal(t, "keep-me", string(data))
}

func TestFreedesktopTrashOtherVolumeTopdirMethods(t *testing.T) {
	root := t.TempDir()
	mount := filepath.Join(root, "mnt")
	sub := filepath.Join(mount, "docs")
	require.NoError(t, os.MkdirAll(sub, 0o755))

	// 场景 1：topdir/.Trash 存在且带 sticky 位且非符号链接 → 使用 .Trash/$uid。
	sharedTrash := filepath.Join(mount, ".Trash")
	require.NoError(t, os.Mkdir(sharedTrash, 0o777))
	require.NoError(t, os.Chmod(sharedTrash, 0o777|os.ModeSticky))

	f1 := filepath.Join(sub, "a.txt")
	require.NoError(t, os.WriteFile(f1, []byte("one"), 0o600))

	env := freedesktopEnv{
		xdgDataHome: filepath.Join(root, "home-xdg"),
		uid:         501,
		now:         time.Now,
		statDev: func(p string) (uint64, error) {
			if strings.HasPrefix(p, mount) {
				return 999, nil
			}
			return 100, nil
		},
	}
	trashed1, err := trashFreedesktopWithEnv(f1, env)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(mount, ".Trash", "501", "files", "a.txt"), trashed1)
	info1, err := os.ReadFile(filepath.Clean(filepath.Join(mount, ".Trash", "501", "info", "a.txt.trashinfo")))
	require.NoError(t, err)
	assert.Contains(t, string(info1), "Path=docs/a.txt\n", "非主卷 trashinfo Path 应相对 topdir")

	// 场景 2：.Trash 是符号链接 → 规范要求拒绝，回退到 .Trash-$uid。
	mount2 := filepath.Join(root, "mnt2")
	sub2 := filepath.Join(mount2, "sub")
	require.NoError(t, os.MkdirAll(sub2, 0o755))
	require.NoError(t, os.Symlink(sharedTrash, filepath.Join(mount2, ".Trash")))
	f2 := filepath.Join(sub2, "b.txt")
	require.NoError(t, os.WriteFile(f2, []byte("two"), 0o600))

	env2 := freedesktopEnv{
		xdgDataHome: filepath.Join(root, "home-xdg"),
		uid:         501,
		now:         time.Now,
		statDev: func(p string) (uint64, error) {
			if strings.HasPrefix(p, mount2) {
				return 888, nil
			}
			return 100, nil
		},
	}
	trashed2, err := trashFreedesktopWithEnv(f2, env2)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(mount2, ".Trash-501", "files", "b.txt"), trashed2)
}
