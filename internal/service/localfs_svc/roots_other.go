//go:build !windows

package localfs_svc

// listPlatformRoots 在非 Windows 平台没有虚拟根层。
func listPlatformRoots(_ string) ([]FileEntry, bool, error) {
	return nil, false, nil
}
