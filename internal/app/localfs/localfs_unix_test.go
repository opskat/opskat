//go:build !windows

package localfs

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/service/localfs_svc"
)

func TestLocalFSCapabilitiesAndPermissionsOnUnix(t *testing.T) {
	b := newTestLocalFS(t)
	assert.True(t, b.Capabilities().Permissions)

	root := t.TempDir()
	file := filepath.Join(root, "a.txt")
	require.NoError(t, os.WriteFile(file, []byte("a"), 0o644))
	require.NoError(t, b.ApplyPermissions(localfs_svc.PermissionApplyRequest{Path: file, Mode: "0600"}))
	info, err := os.Stat(file)
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0o600), info.Mode().Perm())
}
