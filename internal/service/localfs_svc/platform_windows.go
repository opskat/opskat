//go:build windows

package localfs_svc

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

func permissionsSupported() bool { return false }

func ownershipFromInfo(_ os.FileInfo) (uint32, uint32) {
	return 0, 0
}

func isCrossDeviceError(err error) bool {
	return errors.Is(err, windows.ERROR_NOT_SAME_DEVICE)
}
