package external_edit_svc

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

type fileStat struct {
	IsDir     bool
	IsRegular bool
	Perm      fs.FileMode
}

type detectFS interface {
	Stat(p string) (fileStat, error)
	ReadFile(p string) ([]byte, error)
	ReadDir(p string) ([]string, error)
	Glob(pattern string) ([]string, error)
}

type osDetectFS struct{}

func (osDetectFS) Stat(p string) (fileStat, error) {
	info, err := os.Stat(p)
	if err != nil {
		return fileStat{}, err
	}
	return fileStat{
		IsDir:     info.IsDir(),
		IsRegular: info.Mode().IsRegular(),
		Perm:      info.Mode().Perm(),
	}, nil
}

func (osDetectFS) ReadFile(p string) ([]byte, error) {
	return os.ReadFile(p) //nolint:gosec // reads validated local editor metadata (Info.plist / Toolbox state.json)
}

func (osDetectFS) ReadDir(p string) ([]string, error) {
	entries, err := os.ReadDir(p)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names, nil
}

func (osDetectFS) Glob(pattern string) ([]string, error) {
	return filepath.Glob(pattern)
}

type toolboxStateFile struct {
	Tools []toolboxTool `json:"tools"`
}

type toolboxTool struct {
	ProductCode     string `json:"productCode"`
	InstallLocation string `json:"installLocation"`
	LaunchCommand   string `json:"launchCommand"`
	DisplayName     string `json:"displayName"`
}

type uninstallEntry struct {
	DisplayName     string
	InstallLocation string
	DisplayIcon     string
}

type windowsSnapshot struct {
	Env              map[string]string
	AppPaths         map[string][]string // lowercase exe name -> candidate paths (HKCU before HKLM)
	UninstallEntries []uninstallEntry    // one-pass index (HKCU -> HKLM -> WOW6432Node)
	ToolboxTools     []toolboxTool
	PathDirs         []string
	FS               detectFS
}

type darwinSnapshot struct {
	HomeDir      string
	AppRoots     []string
	PathDirs     []string
	ToolboxTools []toolboxTool
	FS           detectFS
}

type linuxSnapshot struct {
	HomeDir      string
	PathDirs     []string
	ToolboxTools []toolboxTool
	FS           detectFS
}

func (s *windowsSnapshot) fs() detectFS {
	if s != nil && s.FS != nil {
		return s.FS
	}
	return osDetectFS{}
}

func (s *windowsSnapshot) envVar(name string) string {
	if s != nil && s.Env != nil {
		for k, v := range s.Env {
			if strings.EqualFold(k, name) {
				if trimmed := strings.TrimSpace(v); trimmed != "" {
					return trimmed
				}
			}
		}
	}
	if strings.EqualFold(name, "WINDIR") {
		return `C:\Windows`
	}
	return ""
}

func (s *darwinSnapshot) fs() detectFS {
	if s != nil && s.FS != nil {
		return s.FS
	}
	return osDetectFS{}
}

func (s *linuxSnapshot) fs() detectFS {
	if s != nil && s.FS != nil {
		return s.FS
	}
	return osDetectFS{}
}

func parseToolboxState(data []byte) []toolboxTool {
	if len(data) == 0 {
		return nil
	}
	var parsed toolboxStateFile
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil
	}
	return parsed.Tools
}

func readToolboxState(filePath string, dfs detectFS) []toolboxTool {
	if strings.TrimSpace(filePath) == "" {
		return nil
	}
	if dfs == nil {
		dfs = osDetectFS{}
	}
	data, err := dfs.ReadFile(filePath)
	if err != nil {
		return nil
	}
	return parseToolboxState(data)
}

func detectWindowsPresets(snap *windowsSnapshot) []rankedEditor {
	if snap == nil {
		snap = &windowsSnapshot{}
	}
	results := make([]rankedEditor, 0, len(tier1EditorPresets))
	for _, preset := range tier1EditorPresets {
		if preset.Windows == nil {
			continue
		}
		resolved := resolveWindowsPreset(preset, snap)
		results = append(results, rankedEditor{
			editor: Editor{
				ID:             preset.ID,
				Name:           preset.Name,
				Path:           resolved,
				Args:           cloneArgs(preset.DefaultArgs),
				BuiltIn:        true,
				Available:      resolved != "",
				AutoSaveOnBlur: preset.AutoSaveOnBlur,
			},
			priority: preset.Priority,
		})
	}
	return results
}

func resolveWindowsPreset(preset editorPreset, snap *windowsSnapshot) string {
	spec := preset.Windows
	dfs := snap.fs()
	validate := func(candidate string) string {
		resolved, err := validateExecutableForOS("windows", candidate, dfs)
		if err != nil {
			return ""
		}
		return resolved
	}

	// Stage 1: Registry App Paths (HKCU -> HKLM)
	for _, appExe := range spec.AppPaths {
		candidates := lookupAppPaths(snap.AppPaths, appExe)
		for _, raw := range candidates {
			if resolved := validate(stripQuotes(raw)); resolved != "" {
				return resolved
			}
		}
	}

	// Stage 2: JetBrains Toolbox state.json
	if len(preset.ToolboxCodes) > 0 {
		var relExes []string
		if spec.Uninstall != nil {
			relExes = spec.Uninstall.RelExes
		}
		if resolved := resolveToolboxLaunch(
			snap.ToolboxTools,
			preset.ToolboxCodes,
			func(p string) bool { return isAbsForOS("windows", p) },
			joinWindowsPath,
			relExes,
			validate,
		); resolved != "" {
			return resolved
		}
	}

	// Stage 3: Registry Uninstall one-pass index
	if spec.Uninstall != nil {
		for _, entry := range snap.UninstallEntries {
			if !matchesUninstallDisplayName(entry.DisplayName, *spec.Uninstall) {
				continue
			}
			installDir := stripQuotes(entry.InstallLocation)
			if installDir != "" {
				for _, relExe := range spec.Uninstall.RelExes {
					if resolved := validate(joinWindowsPath(installDir, relExe)); resolved != "" {
						return resolved
					}
				}
			}
			iconPath := parseDisplayIconPath(entry.DisplayIcon)
			if iconPath != "" && matchesAllowedWindowsExe(iconPath, spec.Uninstall.ExeNames) {
				if resolved := validate(iconPath); resolved != "" {
					return resolved
				}
			}
		}
	}

	// Stage 4: PATH lookup (direct .exe, then .cmd shim -> sibling/parent .exe)
	pathDirs := dedupDirs(snap.PathDirs, true)
	for _, exeName := range spec.PathExes {
		for _, dir := range pathDirs {
			if resolved := validate(joinWindowsPath(dir, exeName)); resolved != "" {
				return resolved
			}
		}
	}
	for _, shim := range spec.PathCmdShims {
		for _, dir := range pathDirs {
			shimPath := joinWindowsPath(dir, shim.Cmd)
			if !isRegularFile(dfs, shimPath) {
				continue
			}
			for _, relExe := range shim.RelExes {
				if resolved := validate(joinWindowsPath(dir, relExe)); resolved != "" {
					return resolved
				}
			}
		}
	}

	// Stage 5: Known default install paths & versioned globs
	for _, kp := range spec.KnownPaths {
		root := snap.envVar(kp.EnvVar)
		if root == "" {
			continue
		}
		if resolved := validate(joinWindowsPath(root, kp.RelPath)); resolved != "" {
			return resolved
		}
	}
	for _, kg := range spec.KnownGlobs {
		root := snap.envVar(kg.EnvVar)
		if root == "" {
			continue
		}
		pattern := joinWindowsPath(root, kg.RelPath)
		matches, err := dfs.Glob(pattern)
		if err != nil || len(matches) == 0 {
			continue
		}
		sort.Sort(sort.Reverse(sort.StringSlice(matches)))
		for _, match := range matches {
			if resolved := validate(match); resolved != "" {
				return resolved
			}
		}
	}

	return ""
}

func detectDarwinPresets(snap *darwinSnapshot) []rankedEditor {
	if snap == nil {
		snap = &darwinSnapshot{}
	}
	results := make([]rankedEditor, 0, len(tier1EditorPresets))
	for _, preset := range tier1EditorPresets {
		if preset.Darwin == nil {
			continue
		}
		resolved := resolveDarwinPreset(preset, snap)
		results = append(results, rankedEditor{
			editor: Editor{
				ID:             preset.ID,
				Name:           preset.Name,
				Path:           resolved,
				Args:           mergePresetArgs(preset.DefaultArgs, preset.Darwin.Args),
				BuiltIn:        true,
				Available:      resolved != "",
				AutoSaveOnBlur: preset.AutoSaveOnBlur,
			},
			priority: preset.Priority,
		})
	}
	return results
}

func resolveDarwinPreset(preset editorPreset, snap *darwinSnapshot) string {
	spec := preset.Darwin
	dfs := snap.fs()
	validate := func(candidate string) string {
		resolved, err := validateExecutableForOS("darwin", candidate, dfs)
		if err != nil {
			return ""
		}
		return resolved
	}

	// Stage 1: JetBrains Toolbox state.json
	if len(preset.ToolboxCodes) > 0 {
		if resolved := resolveToolboxLaunch(
			snap.ToolboxTools,
			preset.ToolboxCodes,
			func(p string) bool { return isAbsForOS("darwin", p) },
			joinPOSIXPath,
			nil,
			validate,
		); resolved != "" {
			return resolved
		}
	}

	// Stage 2: .app bundles in /Applications, ~/Applications, ~/Applications/JetBrains Toolbox
	appRoots := snap.AppRoots
	if len(appRoots) == 0 {
		appRoots = defaultDarwinAppRoots(snap.HomeDir)
	}
	for _, bundleName := range spec.AppBundles {
		for _, root := range appRoots {
			bundlePath := joinPOSIXPath(root, bundleName)
			if resolved, err := resolveMacAppBundle(bundlePath, spec.BundleFallbackRelExes, dfs); err == nil {
				return resolved
			}
		}
	}

	// Stage 3: $PATH + /opt/homebrew/bin + /usr/local/bin
	searchDirs := make([]string, 0, len(snap.PathDirs)+2)
	searchDirs = append(searchDirs, snap.PathDirs...)
	searchDirs = append(searchDirs, "/opt/homebrew/bin", "/usr/local/bin")
	searchDirs = dedupDirs(searchDirs, false)
	for _, binName := range spec.BinNames {
		for _, dir := range searchDirs {
			if resolved := validate(joinPOSIXPath(dir, binName)); resolved != "" {
				return resolved
			}
		}
	}

	// Stage 4: Known paths
	for _, kp := range spec.KnownPaths {
		if resolved := validate(kp); resolved != "" {
			return resolved
		}
	}

	return ""
}

func defaultDarwinAppRoots(homeDir string) []string {
	roots := make([]string, 0, 3)
	roots = append(roots, "/Applications")
	homeDir = strings.TrimSpace(homeDir)
	if homeDir != "" {
		roots = append(roots,
			joinPOSIXPath(homeDir, "Applications"),
			joinPOSIXPath(homeDir, "Applications", "JetBrains Toolbox"),
		)
	}
	return roots
}

func detectLinuxPresets(snap *linuxSnapshot) []rankedEditor {
	if snap == nil {
		snap = &linuxSnapshot{}
	}
	results := make([]rankedEditor, 0, len(tier1EditorPresets))
	for _, preset := range tier1EditorPresets {
		if preset.Linux == nil {
			continue
		}
		resolved := resolveLinuxPreset(preset, snap)
		results = append(results, rankedEditor{
			editor: Editor{
				ID:             preset.ID,
				Name:           preset.Name,
				Path:           resolved,
				Args:           mergePresetArgs(preset.DefaultArgs, preset.Linux.Args),
				BuiltIn:        true,
				Available:      resolved != "",
				AutoSaveOnBlur: preset.AutoSaveOnBlur,
			},
			priority: preset.Priority,
		})
	}
	return results
}

func resolveLinuxPreset(preset editorPreset, snap *linuxSnapshot) string {
	spec := preset.Linux
	dfs := snap.fs()
	validate := func(candidate string) string {
		resolved, err := validateExecutableForOS("linux", candidate, dfs)
		if err != nil {
			return ""
		}
		return resolved
	}

	// Stage 1: JetBrains Toolbox state.json
	if len(preset.ToolboxCodes) > 0 {
		if resolved := resolveToolboxLaunch(
			snap.ToolboxTools,
			preset.ToolboxCodes,
			func(p string) bool { return isAbsForOS("linux", p) },
			joinPOSIXPath,
			nil,
			validate,
		); resolved != "" {
			return resolved
		}
	}

	// Stage 2: $PATH + ~/.local/bin + /usr/local/bin + /usr/bin + /snap/bin
	searchDirs := make([]string, 0, len(snap.PathDirs)+4)
	searchDirs = append(searchDirs, snap.PathDirs...)
	if home := strings.TrimSpace(snap.HomeDir); home != "" {
		searchDirs = append(searchDirs, joinPOSIXPath(home, ".local", "bin"))
	}
	searchDirs = append(searchDirs, "/usr/local/bin", "/usr/bin", "/snap/bin")
	searchDirs = dedupDirs(searchDirs, false)
	for _, binName := range spec.BinNames {
		for _, dir := range searchDirs {
			if resolved := validate(joinPOSIXPath(dir, binName)); resolved != "" {
				return resolved
			}
		}
	}

	// Stage 3: /opt versioned globs & known paths
	for _, pattern := range spec.OptGlobs {
		matches, err := dfs.Glob(pattern)
		if err != nil || len(matches) == 0 {
			continue
		}
		sort.Sort(sort.Reverse(sort.StringSlice(matches)))
		for _, match := range matches {
			if resolved := validate(match); resolved != "" {
				return resolved
			}
		}
	}
	for _, kp := range spec.KnownPaths {
		if resolved := validate(kp); resolved != "" {
			return resolved
		}
	}

	return ""
}

func resolveToolboxLaunch(
	tools []toolboxTool,
	codes []string,
	isAbsFn func(string) bool,
	joinFn func(...string) string,
	relExes []string,
	validate func(string) string,
) string {
	for _, code := range codes {
		for _, tool := range tools {
			if !strings.EqualFold(strings.TrimSpace(tool.ProductCode), code) {
				continue
			}
			installLoc := stripQuotes(tool.InstallLocation)
			launchCmd := stripQuotes(tool.LaunchCommand)
			if launchCmd != "" {
				candidate := launchCmd
				if !isAbsFn(candidate) && installLoc != "" {
					candidate = joinFn(installLoc, candidate)
				}
				if resolved := validate(candidate); resolved != "" {
					return resolved
				}
			}
			if installLoc != "" {
				for _, rel := range relExes {
					if resolved := validate(joinFn(installLoc, rel)); resolved != "" {
						return resolved
					}
				}
				if resolved := validate(installLoc); resolved != "" {
					return resolved
				}
			}
		}
	}
	return ""
}

func validateExecutableForOS(targetOS, execPath string, dfs detectFS) (string, error) {
	if dfs == nil {
		dfs = osDetectFS{}
	}
	execPath = strings.TrimSpace(execPath)
	if execPath == "" {
		return "", fmt.Errorf("编辑器路径不能为空")
	}
	if !isAbsForOS(targetOS, execPath) {
		return "", fmt.Errorf("编辑器路径必须是绝对路径")
	}
	ext := strings.ToLower(extForOS(targetOS, execPath))
	if ext == ".bat" || ext == ".cmd" {
		return "", fmt.Errorf("不允许使用 .bat 或 .cmd 作为外部编辑器")
	}
	info, err := dfs.Stat(execPath)
	if err != nil {
		return "", fmt.Errorf("外部编辑器不可访问: %w", err)
	}
	if info.IsDir {
		if targetOS == "darwin" && ext == ".app" {
			return resolveMacAppBundle(execPath, nil, dfs)
		}
		return "", fmt.Errorf("外部编辑器路径不能是目录")
	}
	if !info.IsRegular {
		return "", fmt.Errorf("外部编辑器路径必须是常规文件")
	}
	if targetOS == "windows" {
		if ext != ".exe" {
			return "", fmt.Errorf("仅支持 .exe 格式的 Windows 外部编辑器")
		}
		return execPath, nil
	}
	if info.Perm&0o111 == 0 {
		return "", fmt.Errorf("外部编辑器缺少执行权限")
	}
	return execPath, nil
}

// resolveMacAppBundle resolves a macOS .app bundle directory to a validated
// regular executable file inside the bundle (Contents/Info.plist
// CFBundleExecutable -> Contents/MacOS/<bin>, with fallbacks for binary plists).
func resolveMacAppBundle(bundlePath string, fallbackRelExes []string, dfs detectFS) (string, error) {
	if dfs == nil {
		dfs = osDetectFS{}
	}
	bundlePath = strings.TrimSpace(bundlePath)
	if !isAbsForOS("darwin", bundlePath) || !strings.EqualFold(extForOS("darwin", bundlePath), ".app") {
		return "", fmt.Errorf("外部编辑器不是有效的 macOS 应用包: %s", bundlePath)
	}
	info, err := dfs.Stat(bundlePath)
	if err != nil {
		return "", fmt.Errorf("外部编辑器不可访问: %w", err)
	}
	if !info.IsDir {
		return "", fmt.Errorf("macOS 应用包路径必须是目录: %s", bundlePath)
	}

	validateFile := func(candidate string) (string, bool) {
		st, statErr := dfs.Stat(candidate)
		if statErr != nil || st.IsDir || !st.IsRegular || st.Perm&0o111 == 0 {
			return "", false
		}
		return candidate, true
	}

	plistPath := joinPOSIXPath(bundlePath, "Contents", "Info.plist")
	if plistData, readErr := dfs.ReadFile(plistPath); readErr == nil {
		if execName := parseInfoPlistExecutable(plistData); execName != "" {
			candidate := joinPOSIXPath(bundlePath, "Contents", "MacOS", execName)
			if resolved, ok := validateFile(candidate); ok {
				return resolved, nil
			}
		}
	}

	for _, rel := range fallbackRelExes {
		candidate := joinPOSIXPath(bundlePath, rel)
		if resolved, ok := validateFile(candidate); ok {
			return resolved, nil
		}
	}

	baseName := baseForOS("darwin", bundlePath)
	appName := baseName[:len(baseName)-len(extForOS("darwin", baseName))]
	if appName != "" {
		candidate := joinPOSIXPath(bundlePath, "Contents", "MacOS", appName)
		if resolved, ok := validateFile(candidate); ok {
			return resolved, nil
		}
	}

	macOSDir := joinPOSIXPath(bundlePath, "Contents", "MacOS")
	if entries, dirErr := dfs.ReadDir(macOSDir); dirErr == nil {
		var single string
		count := 0
		for _, name := range entries {
			candidate := joinPOSIXPath(macOSDir, name)
			if resolved, ok := validateFile(candidate); ok {
				single = resolved
				count++
			}
		}
		if count == 1 {
			return single, nil
		}
	}

	return "", fmt.Errorf("无法解析 macOS 应用包内的可执行文件: %s", bundlePath)
}

// parseInfoPlistExecutable parses an XML macOS Info.plist and returns the
// top-level <dict> string value of CFBundleExecutable. Binary plists cleanly
// fail XML parsing and return "" so callers can fall back to known paths.
func parseInfoPlistExecutable(data []byte) string {
	dec := xml.NewDecoder(bytes.NewReader(data))
	dictDepth := 0
	arrayDepth := 0
	expectExec := false

	for {
		tok, err := dec.Token()
		if err != nil {
			return ""
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "dict":
				dictDepth++
				if expectExec && dictDepth > 1 {
					expectExec = false
				}
			case "array":
				arrayDepth++
				expectExec = false
			case "key":
				if dictDepth == 1 && arrayDepth == 0 {
					var key string
					if err := dec.DecodeElement(&key, &t); err != nil {
						return ""
					}
					expectExec = strings.TrimSpace(key) == "CFBundleExecutable"
				}
			case "string":
				if expectExec && dictDepth == 1 && arrayDepth == 0 {
					var value string
					if err := dec.DecodeElement(&value, &t); err != nil {
						return ""
					}
					value = strings.TrimSpace(value)
					if isSafeBundleExecutableName(value) {
						return value
					}
					return ""
				}
			default:
				if dictDepth == 1 && arrayDepth == 0 {
					expectExec = false
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "dict":
				if dictDepth > 0 {
					dictDepth--
				}
			case "array":
				if arrayDepth > 0 {
					arrayDepth--
				}
			}
		}
	}
}

func isSafeBundleExecutableName(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	return !strings.ContainsAny(name, `/\`)
}

func matchesUninstallDisplayName(displayName string, rule uninstallMatchRule) bool {
	lower := strings.ToLower(strings.TrimSpace(displayName))
	if lower == "" {
		return false
	}
	for _, ex := range rule.Excludes {
		if ex != "" && strings.Contains(lower, strings.ToLower(ex)) {
			return false
		}
	}
	for _, prefix := range rule.Prefixes {
		p := strings.ToLower(strings.TrimSpace(prefix))
		if p == "" || !strings.HasPrefix(lower, p) {
			continue
		}
		if len(lower) == len(p) || !isASCIIAlphaNum(lower[len(p)]) {
			return true
		}
	}
	return false
}

func parseDisplayIconPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, `"`) {
		if end := strings.Index(s[1:], `"`); end >= 0 {
			s = strings.TrimSpace(s[1 : 1+end])
		} else {
			s = strings.Trim(s, `"`)
		}
	}
	if idx := strings.LastIndex(s, ","); idx > 0 {
		suffix := strings.TrimSpace(s[idx+1:])
		if isSignedDigits(suffix) {
			s = strings.TrimSpace(s[:idx])
		}
	}
	return strings.Trim(s, `"`)
}

func matchesAllowedWindowsExe(candidatePath string, allowedNames []string) bool {
	base := baseForOS("windows", candidatePath)
	if base == "" {
		return false
	}
	if len(allowedNames) == 0 {
		lower := strings.ToLower(base)
		return !strings.HasPrefix(lower, "unins") && !strings.HasPrefix(lower, "uninstall")
	}
	for _, allowed := range allowedNames {
		if strings.EqualFold(base, allowed) {
			return true
		}
	}
	return false
}

func lookupAppPaths(appPaths map[string][]string, exeName string) []string {
	if len(appPaths) == 0 {
		return nil
	}
	if list, ok := appPaths[strings.ToLower(exeName)]; ok {
		return list
	}
	for k, list := range appPaths {
		if strings.EqualFold(k, exeName) {
			return list
		}
	}
	return nil
}

func isRegularFile(dfs detectFS, p string) bool {
	info, err := dfs.Stat(p)
	return err == nil && !info.IsDir && info.IsRegular
}

func mergePresetArgs(baseArgs, osArgs []string) []string {
	if len(osArgs) > 0 {
		return cloneArgs(osArgs)
	}
	return cloneArgs(baseArgs)
}

func splitPathList(raw string, sep byte) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, string(sep))
	dirs := make([]string, 0, len(parts))
	for _, part := range parts {
		if cleaned := stripQuotes(part); cleaned != "" {
			dirs = append(dirs, cleaned)
		}
	}
	return dirs
}

func dedupDirs(dirs []string, caseInsensitive bool) []string {
	if len(dirs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(dirs))
	out := make([]string, 0, len(dirs))
	for _, dir := range dirs {
		dir = stripQuotes(dir)
		if dir == "" {
			continue
		}
		var key string
		if caseInsensitive {
			key = strings.ToLower(cleanWindowsPath(dir))
		} else {
			key = path.Clean(dir)
		}
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, dir)
	}
	return out
}

func stripQuotes(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	return s
}

func isAbsForOS(targetOS, p string) bool {
	if targetOS == "windows" {
		if len(p) >= 3 && isASCIILetter(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/') {
			return true
		}
		return strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`)
	}
	return strings.HasPrefix(p, "/")
}

func baseForOS(targetOS, p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if targetOS == "windows" {
		p = strings.ReplaceAll(p, `\`, "/")
	}
	return path.Base(p)
}

func extForOS(targetOS, p string) string {
	return path.Ext(baseForOS(targetOS, p))
}

func cleanWindowsPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	slash := strings.ReplaceAll(p, `\`, "/")
	if strings.HasPrefix(slash, "//") {
		cleaned := "//" + strings.TrimPrefix(path.Clean(slash), "/")
		return strings.ReplaceAll(cleaned, "/", `\`)
	}
	if len(slash) >= 2 && isASCIILetter(slash[0]) && slash[1] == ':' {
		drive := slash[:2]
		rest := slash[2:]
		if rest == "" {
			return drive + `\`
		}
		if !strings.HasPrefix(rest, "/") {
			rest = "/" + rest
		}
		cleaned := path.Clean(rest)
		return drive + strings.ReplaceAll(cleaned, "/", `\`)
	}
	return strings.ReplaceAll(path.Clean(slash), "/", `\`)
}

func joinWindowsPath(parts ...string) string {
	nonEmpty := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		nonEmpty = append(nonEmpty, strings.ReplaceAll(part, `\`, "/"))
	}
	if len(nonEmpty) == 0 {
		return ""
	}
	return cleanWindowsPath(strings.Join(nonEmpty, "/"))
}

func joinPOSIXPath(parts ...string) string {
	nonEmpty := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		nonEmpty = append(nonEmpty, part)
	}
	if len(nonEmpty) == 0 {
		return ""
	}
	return path.Join(nonEmpty...)
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isASCIIAlphaNum(b byte) bool {
	return isASCIILetter(b) || (b >= '0' && b <= '9')
}

func isSignedDigits(s string) bool {
	if s == "" {
		return false
	}
	if s[0] == '-' || s[0] == '+' {
		s = s[1:]
	}
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
