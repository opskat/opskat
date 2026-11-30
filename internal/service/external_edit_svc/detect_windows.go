//go:build windows

package external_edit_svc

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

func detectOSPresets() []rankedEditor {
	return detectWindowsPresets(collectWindowsSnapshot())
}

func collectWindowsSnapshot() *windowsSnapshot {
	env := map[string]string{
		"WINDIR":            os.Getenv("WINDIR"),
		"LOCALAPPDATA":      os.Getenv("LOCALAPPDATA"),
		"ProgramFiles":      os.Getenv("ProgramFiles"),
		"ProgramFiles(x86)": os.Getenv("ProgramFiles(x86)"),
	}

	var toolboxTools []toolboxTool
	if localAppData := strings.TrimSpace(env["LOCALAPPDATA"]); localAppData != "" {
		statePath := filepath.Join(localAppData, "JetBrains", "Toolbox", "state.json")
		toolboxTools = readToolboxState(statePath, osDetectFS{})
	}

	return &windowsSnapshot{
		Env:              env,
		AppPaths:         readWindowsAppPaths(),
		UninstallEntries: readWindowsUninstallEntries(),
		ToolboxTools:     toolboxTools,
		PathDirs:         collectWindowsPathDirs(),
		FS:               osDetectFS{},
	}
}

func readWindowsAppPaths() map[string][]string {
	result := make(map[string][]string)
	roots := []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE}
	const baseKey = `Software\Microsoft\Windows\CurrentVersion\App Paths`

	for _, root := range roots {
		k, err := registry.OpenKey(root, baseKey, registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			continue
		}
		names, err := k.ReadSubKeyNames(-1)
		_ = k.Close()
		if err != nil {
			continue
		}
		for _, name := range names {
			sub, openErr := registry.OpenKey(root, baseKey+`\`+name, registry.QUERY_VALUE)
			if openErr != nil {
				continue
			}
			val := readRegistryStringValue(sub, "")
			_ = sub.Close()
			if val == "" {
				continue
			}
			key := strings.ToLower(strings.TrimSpace(name))
			result[key] = append(result[key], val)
		}
	}
	return result
}

func readWindowsUninstallEntries() []uninstallEntry {
	type regLocation struct {
		root registry.Key
		path string
	}
	locations := []regLocation{
		{root: registry.CURRENT_USER, path: `Software\Microsoft\Windows\CurrentVersion\Uninstall`},
		{root: registry.LOCAL_MACHINE, path: `Software\Microsoft\Windows\CurrentVersion\Uninstall`},
		{root: registry.LOCAL_MACHINE, path: `Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`},
	}

	entries := make([]uninstallEntry, 0, 128)
	for _, loc := range locations {
		k, err := registry.OpenKey(loc.root, loc.path, registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			continue
		}
		names, err := k.ReadSubKeyNames(-1)
		_ = k.Close()
		if err != nil {
			continue
		}
		for _, name := range names {
			sub, openErr := registry.OpenKey(loc.root, loc.path+`\`+name, registry.QUERY_VALUE)
			if openErr != nil {
				continue
			}
			displayName := readRegistryStringValue(sub, "DisplayName")
			installLoc := readRegistryStringValue(sub, "InstallLocation")
			displayIcon := readRegistryStringValue(sub, "DisplayIcon")
			_ = sub.Close()

			if displayName == "" || (installLoc == "" && displayIcon == "") {
				continue
			}
			entries = append(entries, uninstallEntry{
				DisplayName:     displayName,
				InstallLocation: installLoc,
				DisplayIcon:     displayIcon,
			})
		}
	}
	return entries
}

func collectWindowsPathDirs() []string {
	dirs := splitPathList(os.Getenv("PATH"), ';')

	if userPath := readRegistryPath(registry.CURRENT_USER, `Environment`); userPath != "" {
		dirs = append(dirs, splitPathList(userPath, ';')...)
	}
	if sysPath := readRegistryPath(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`); sysPath != "" {
		dirs = append(dirs, splitPathList(sysPath, ';')...)
	}
	return dedupDirs(dirs, true)
}

func readRegistryPath(root registry.Key, subKey string) string {
	k, err := registry.OpenKey(root, subKey, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer func() { _ = k.Close() }()

	val, _, err := k.GetStringValue("Path")
	if err != nil {
		return ""
	}
	if expanded, expErr := registry.ExpandString(val); expErr == nil {
		return strings.TrimSpace(expanded)
	}
	return strings.TrimSpace(val)
}

func readRegistryStringValue(k registry.Key, name string) string {
	val, valType, err := k.GetStringValue(name)
	if err != nil {
		return ""
	}
	if valType == registry.EXPAND_SZ {
		if expanded, expErr := registry.ExpandString(val); expErr == nil {
			val = expanded
		}
	}
	return strings.TrimSpace(val)
}
