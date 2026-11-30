//go:build darwin

package external_edit_svc

import (
	"os"
	"path/filepath"
)

func detectOSPresets() []rankedEditor {
	return detectDarwinPresets(collectDarwinSnapshot())
}

func collectDarwinSnapshot() *darwinSnapshot {
	homeDir, _ := os.UserHomeDir()
	var toolboxTools []toolboxTool
	if homeDir != "" {
		statePath := filepath.Join(homeDir, "Library", "Application Support", "JetBrains", "Toolbox", "state.json")
		toolboxTools = readToolboxState(statePath, osDetectFS{})
	}
	return &darwinSnapshot{
		HomeDir:      homeDir,
		AppRoots:     defaultDarwinAppRoots(homeDir),
		PathDirs:     splitPathList(os.Getenv("PATH"), ':'),
		ToolboxTools: toolboxTools,
		FS:           osDetectFS{},
	}
}
