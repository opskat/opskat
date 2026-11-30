//go:build linux

package external_edit_svc

import (
	"os"
	"path/filepath"
)

func detectOSPresets() []rankedEditor {
	return detectLinuxPresets(collectLinuxSnapshot())
}

func collectLinuxSnapshot() *linuxSnapshot {
	homeDir, _ := os.UserHomeDir()
	var toolboxTools []toolboxTool
	if homeDir != "" {
		statePath := filepath.Join(homeDir, ".local", "share", "JetBrains", "Toolbox", "state.json")
		toolboxTools = readToolboxState(statePath, osDetectFS{})
	}
	return &linuxSnapshot{
		HomeDir:      homeDir,
		PathDirs:     splitPathList(os.Getenv("PATH"), ':'),
		ToolboxTools: toolboxTools,
		FS:           osDetectFS{},
	}
}
