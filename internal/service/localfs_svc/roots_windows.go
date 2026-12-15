//go:build windows

package localfs_svc

import (
	"fmt"

	"golang.org/x/sys/windows"
)

// listPlatformRoots 在 Windows 根层（`\` 或 `/`）列出所有盘符。
func listPlatformRoots(path string) ([]FileEntry, bool, error) {
	if path != `\` && path != `/` {
		return nil, false, nil
	}
	mask, err := windows.GetLogicalDrives()
	if err != nil {
		return nil, true, fmt.Errorf("列出盘符失败: %w", err)
	}
	entries := make([]FileEntry, 0, 26)
	for i := 0; i < 26; i++ {
		if mask&(1<<uint(i)) == 0 {
			continue
		}
		entries = append(entries, FileEntry{
			Name:  fmt.Sprintf("%c:\\", 'A'+i),
			IsDir: true,
		})
	}
	return entries, true, nil
}
