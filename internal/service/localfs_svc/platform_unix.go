//go:build !windows

package localfs_svc

import (
	"errors"
	"os"
	"syscall"
)

func permissionsSupported() bool { return true }

func ownershipFromInfo(info os.FileInfo) (uint32, uint32) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return 0, 0
	}
	return uint32(stat.Uid), uint32(stat.Gid)
}

func isCrossDeviceError(err error) bool {
	return errors.Is(err, syscall.EXDEV)
}
