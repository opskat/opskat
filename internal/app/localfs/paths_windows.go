//go:build windows

package localfs

import "path/filepath"

// Windows 上 `\` 或 `/` 是本机虚拟根层（列出各盘符），也视为合法绝对路径。
func isAcceptedPath(p string) bool {
	return p == `\` || p == `/` || filepath.IsAbs(p)
}
