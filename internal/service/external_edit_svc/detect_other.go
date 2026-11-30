//go:build !windows && !darwin && !linux

package external_edit_svc

import "os"

func detectOSPresets() []rankedEditor {
	homeDir, _ := os.UserHomeDir()
	return detectLinuxPresets(&linuxSnapshot{
		HomeDir:  homeDir,
		PathDirs: splitPathList(os.Getenv("PATH"), ':'),
		FS:       osDetectFS{},
	})
}
