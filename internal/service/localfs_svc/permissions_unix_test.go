//go:build !windows

package localfs_svc

import (
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func assertPerm(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	require.NoError(t, err)
	assert.Equal(t, want, info.Mode().Perm(), path)
}

func TestCapabilitiesPermissionsOnUnix(t *testing.T) {
	assert.True(t, New().Capabilities().Permissions)
}

func TestApplyPermissionsChmodRecursive(t *testing.T) {
	root := t.TempDir()
	sub := filepath.Join(root, "sub")
	file := filepath.Join(root, "a.txt")
	nested := filepath.Join(sub, "nested.txt")
	require.NoError(t, os.Mkdir(sub, 0o755))
	require.NoError(t, os.WriteFile(file, []byte("a"), 0o644))
	require.NoError(t, os.WriteFile(nested, []byte("n"), 0o644))
	service := New()

	require.NoError(t, service.ApplyPermissions(PermissionApplyRequest{
		Path: root, Mode: "0700", Recursive: true, RecursiveTarget: "all",
	}))
	assertPerm(t, root, 0o700)
	assertPerm(t, sub, 0o700)
	assertPerm(t, file, 0o700)
	assertPerm(t, nested, 0o700)

	require.NoError(t, os.Chmod(root, 0o755))
	require.NoError(t, os.Chmod(sub, 0o755))
	require.NoError(t, service.ApplyPermissions(PermissionApplyRequest{
		Path: root, Mode: "0640", Recursive: true, RecursiveTarget: "files",
	}))
	assertPerm(t, root, 0o755)
	assertPerm(t, sub, 0o755)
	assertPerm(t, file, 0o640)
	assertPerm(t, nested, 0o640)

	require.NoError(t, service.ApplyPermissions(PermissionApplyRequest{
		Path: root, Mode: "0711", Recursive: true, RecursiveTarget: "dirs",
	}))
	assertPerm(t, root, 0o711)
	assertPerm(t, sub, 0o711)
	assertPerm(t, file, 0o640)

	assert.Error(t, service.ApplyPermissions(PermissionApplyRequest{Path: root, Mode: "999"}))
}

func TestApplyPermissionsChownAndRejectsFailure(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "a.txt")
	require.NoError(t, os.WriteFile(file, []byte("a"), 0o600))
	service := New()

	uid, gid := os.Getuid(), os.Getgid()
	require.NoError(t, service.ApplyPermissions(PermissionApplyRequest{
		Path: file, Owner: strconv.Itoa(uid), Group: strconv.Itoa(gid),
	}))
	info, err := os.Stat(file)
	require.NoError(t, err)
	stat, ok := info.Sys().(*syscall.Stat_t)
	require.True(t, ok)
	assert.Equal(t, uint32(uid), stat.Uid)
	assert.Equal(t, uint32(gid), stat.Gid)

	err = service.ApplyPermissions(PermissionApplyRequest{
		Path: file, Owner: "no-such-user-opskat-test",
	})
	require.Error(t, err, "属主解析/修改失败必须报错，不能静默忽略")
}
