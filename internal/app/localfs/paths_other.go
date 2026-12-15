//go:build !windows

package localfs

import "path/filepath"

func isAcceptedPath(p string) bool {
	return filepath.IsAbs(p)
}
