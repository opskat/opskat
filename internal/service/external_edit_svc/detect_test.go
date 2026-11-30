package external_edit_svc

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type memFile struct {
	stat fileStat
	data []byte
}

type memDetectFS struct {
	windows bool
	entries map[string]memFile // normalized key -> entry
	orig    map[string]string  // normalized key -> original path
}

func newMemDetectFS(windows bool) *memDetectFS {
	return &memDetectFS{
		windows: windows,
		entries: make(map[string]memFile),
		orig:    make(map[string]string),
	}
}

func (m *memDetectFS) norm(p string) string {
	if m.windows {
		return strings.ToLower(cleanWindowsPath(p))
	}
	return path.Clean(strings.TrimSpace(p))
}

func (m *memDetectFS) addDir(p string) {
	var orig string
	if m.windows {
		orig = cleanWindowsPath(p)
	} else {
		orig = path.Clean(p)
	}
	key := m.norm(orig)
	if _, exists := m.entries[key]; !exists {
		m.entries[key] = memFile{stat: fileStat{IsDir: true, Perm: 0o755}}
		m.orig[key] = orig
	}
}

func (m *memDetectFS) addFile(p string, perm fs.FileMode, data []byte) {
	var orig string
	if m.windows {
		orig = cleanWindowsPath(p)
	} else {
		orig = path.Clean(p)
	}
	key := m.norm(orig)
	m.entries[key] = memFile{
		stat: fileStat{IsRegular: true, Perm: perm},
		data: append([]byte(nil), data...),
	}
	m.orig[key] = orig
	m.addParents(orig)
}

func (m *memDetectFS) addParents(orig string) {
	if m.windows {
		slash := strings.ReplaceAll(orig, `\`, "/")
		for {
			parent := path.Dir(slash)
			if parent == slash || parent == "." || parent == "/" || (len(parent) == 2 && parent[1] == ':') {
				break
			}
			m.addDir(cleanWindowsPath(parent))
			slash = parent
		}
		return
	}
	cur := orig
	for {
		parent := path.Dir(cur)
		if parent == cur || parent == "." {
			break
		}
		m.addDir(parent)
		if parent == "/" {
			break
		}
		cur = parent
	}
}

func (m *memDetectFS) Stat(p string) (fileStat, error) {
	entry, ok := m.entries[m.norm(p)]
	if !ok {
		return fileStat{}, os.ErrNotExist
	}
	return entry.stat, nil
}

func (m *memDetectFS) ReadFile(p string) ([]byte, error) {
	entry, ok := m.entries[m.norm(p)]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), entry.data...), nil
}

func (m *memDetectFS) ReadDir(p string) ([]string, error) {
	dirKey := m.norm(p)
	entry, ok := m.entries[dirKey]
	if !ok || !entry.stat.IsDir {
		return nil, os.ErrNotExist
	}
	seen := make(map[string]struct{})
	var names []string
	for k, orig := range m.orig {
		if k == dirKey {
			continue
		}
		var parent, name string
		if m.windows {
			slash := strings.ReplaceAll(orig, `\`, "/")
			parent = m.norm(cleanWindowsPath(path.Dir(slash)))
			name = path.Base(slash)
		} else {
			parent = m.norm(path.Dir(orig))
			name = path.Base(orig)
		}
		if parent == dirKey {
			if _, dup := seen[name]; !dup {
				seen[name] = struct{}{}
				names = append(names, name)
			}
		}
	}
	sort.Strings(names)
	return names, nil
}

func (m *memDetectFS) Glob(pattern string) ([]string, error) {
	var normPat string
	if m.windows {
		normPat = strings.ToLower(strings.ReplaceAll(cleanWindowsPath(pattern), `\`, "/"))
	} else {
		normPat = path.Clean(pattern)
	}
	var matches []string
	for k, orig := range m.orig {
		candidate := orig
		if m.windows {
			candidate = strings.ReplaceAll(k, `\`, "/")
		}
		ok, err := path.Match(normPat, candidate)
		if err != nil {
			return nil, err
		}
		if ok {
			matches = append(matches, orig)
		}
	}
	sort.Strings(matches)
	return matches, nil
}

func findRankedEditor(list []rankedEditor, id string) *Editor {
	for _, entry := range list {
		if entry.editor.ID == id {
			cloned := entry.editor
			return &cloned
		}
	}
	return nil
}

func TestDetectWindowsPresetsNonCDriveVSCodeViaUninstallAppPathsAndPathShim(t *testing.T) {
	const vscodeExe = `D:\app\Microsoft VS Code\Code.exe`
	const vscodeCmd = `D:\app\Microsoft VS Code\bin\code.cmd`

	t.Run("App Paths resolves custom drive install", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(vscodeExe, 0o644, nil)

		snap := &windowsSnapshot{
			AppPaths: map[string][]string{
				"code.exe": {`"` + vscodeExe + `"`},
			},
			FS: fs,
		}
		got := findRankedEditor(detectWindowsPresets(snap), "vscode")
		require.NotNil(t, got)
		assert.True(t, got.Available)
		assert.Equal(t, vscodeExe, got.Path)
	})

	t.Run("Uninstall resolves custom drive install via InstallLocation", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(vscodeExe, 0o644, nil)

		snap := &windowsSnapshot{
			UninstallEntries: []uninstallEntry{
				{
					DisplayName:     "Microsoft Visual Studio Code (User)",
					InstallLocation: `D:\app\Microsoft VS Code\`,
					DisplayIcon:     vscodeExe,
				},
			},
			FS: fs,
		}
		got := findRankedEditor(detectWindowsPresets(snap), "vscode")
		require.NotNil(t, got)
		assert.True(t, got.Available)
		assert.Equal(t, vscodeExe, got.Path)
	})

	t.Run("PATH code.cmd shim resolves parent Code.exe while rejecting .cmd itself", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(vscodeCmd, 0o644, []byte("@echo off\r\n"))
		fs.addFile(vscodeExe, 0o644, nil)

		// .cmd itself MUST be rejected by validateExecutableForOS
		_, err := validateExecutableForOS("windows", vscodeCmd, fs)
		require.Error(t, err)
		assert.Contains(t, err.Error(), ".cmd")

		snap := &windowsSnapshot{
			PathDirs: []string{`D:\app\Microsoft VS Code\bin`},
			FS:       fs,
		}
		got := findRankedEditor(detectWindowsPresets(snap), "vscode")
		require.NotNil(t, got)
		assert.True(t, got.Available)
		assert.Equal(t, vscodeExe, got.Path)
	})

	t.Run("PATH code.cmd without sibling Code.exe does NOT fall back to .cmd", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(vscodeCmd, 0o644, []byte("@echo off\r\n"))

		snap := &windowsSnapshot{
			PathDirs: []string{`D:\app\Microsoft VS Code\bin`},
			FS:       fs,
		}
		got := findRankedEditor(detectWindowsPresets(snap), "vscode")
		require.NotNil(t, got)
		assert.False(t, got.Available)
		assert.Empty(t, got.Path)
	})
}

func TestDetectWindowsPresetsVSCodeVsInsidersDisambiguation(t *testing.T) {
	const insidersExe = `D:\app\Microsoft VS Code Insiders\Code - Insiders.exe`
	fs := newMemDetectFS(true)
	fs.addFile(insidersExe, 0o644, nil)

	snap := &windowsSnapshot{
		UninstallEntries: []uninstallEntry{
			{
				DisplayName:     "Microsoft Visual Studio Code Insiders (User)",
				InstallLocation: `D:\app\Microsoft VS Code Insiders\`,
				DisplayIcon:     insidersExe + ",0",
			},
			{
				DisplayName:     "CursorFX",
				InstallLocation: `C:\Program Files\CursorFX`,
				DisplayIcon:     `C:\Program Files\CursorFX\CursorFX.exe,0`,
			},
			{
				DisplayName:     "ZedGraph Designer",
				InstallLocation: `C:\Program Files\ZedGraph`,
				DisplayIcon:     `C:\Program Files\ZedGraph\ZedGraph.exe,0`,
			},
		},
		FS: fs,
	}

	results := detectWindowsPresets(snap)

	vscode := findRankedEditor(results, "vscode")
	require.NotNil(t, vscode)
	assert.False(t, vscode.Available, "VS Code must NOT match Insiders uninstall entry")

	insiders := findRankedEditor(results, "vscode-insiders")
	require.NotNil(t, insiders)
	assert.True(t, insiders.Available)
	assert.Equal(t, insidersExe, insiders.Path)

	cursor := findRankedEditor(results, "cursor")
	require.NotNil(t, cursor)
	assert.False(t, cursor.Available, "Cursor must NOT match CursorFX")

	zed := findRankedEditor(results, "zed")
	require.NotNil(t, zed)
	assert.False(t, zed.Available, "Zed must NOT match ZedGraph")
}

func TestDetectWindowsPresetsAntigravityDisplayIconAndIgnoresAgyCLI(t *testing.T) {
	const agExe = `C:\Users\alice\AppData\Local\Programs\antigravity\Antigravity.exe`
	const agyCli = `C:\Users\alice\bin\agy.exe`

	t.Run("DisplayIcon with empty InstallLocation and ,0 suffix", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(agExe, 0o644, nil)

		snap := &windowsSnapshot{
			UninstallEntries: []uninstallEntry{
				{
					DisplayName:     "Antigravity 2.35.2",
					InstallLocation: "",
					DisplayIcon:     agExe + ",0",
				},
			},
			FS: fs,
		}
		got := findRankedEditor(detectWindowsPresets(snap), "antigravity")
		require.NotNil(t, got)
		assert.True(t, got.Available)
		assert.Equal(t, agExe, got.Path)
	})

	t.Run("agy.exe on PATH is ignored for Antigravity IDE", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(agyCli, 0o644, nil)

		snap := &windowsSnapshot{
			PathDirs: []string{`C:\Users\alice\bin`},
			FS:       fs,
		}
		got := findRankedEditor(detectWindowsPresets(snap), "antigravity")
		require.NotNil(t, got)
		assert.False(t, got.Available)
		assert.Empty(t, got.Path)
	})
}

func TestParseDisplayIconPathCases(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{`C:\Users\alice\AppData\Local\Programs\antigravity\Antigravity.exe,0`, `C:\Users\alice\AppData\Local\Programs\antigravity\Antigravity.exe`},
		{`"C:\Program Files\Notepad++\notepad++.exe",0`, `C:\Program Files\Notepad++\notepad++.exe`},
		{`"C:\Program Files\Typora\Typora.exe,0"`, `C:\Program Files\Typora\Typora.exe`},
		{`C:\Program Files\App\app.exe,-101`, `C:\Program Files\App\app.exe`},
		{`"C:\Program Files\Foo, Inc\Code.exe"`, `C:\Program Files\Foo, Inc\Code.exe`},
		{`D:\Apps\Microsoft VS Code\Code.exe`, `D:\Apps\Microsoft VS Code\Code.exe`},
	}
	for _, tc := range cases {
		assert.Equal(t, tc.want, parseDisplayIconPath(tc.raw), "raw=%q", tc.raw)
	}
}

func TestDetectWindowsPresetsJetBrainsToolboxAndVersionedGlobs(t *testing.T) {
	const ideaAbs = `D:\Apps\JetBrains\IntelliJ IDEA\bin\idea64.exe`
	const webstormAbs = `D:\Apps\JetBrains\WebStorm\bin\webstorm64.exe`
	const golandAbs = `D:\Apps\JetBrains\GoLand\bin\goland64.exe`
	const pycharmAbs = `D:\Apps\JetBrains\PyCharm\bin\pycharm64.exe`

	t.Run("Toolbox state.json with absolute and relative launchCommand", func(t *testing.T) {
		fs := newMemDetectFS(true)
		fs.addFile(ideaAbs, 0o644, nil)
		fs.addFile(webstormAbs, 0o644, nil)
		fs.addFile(golandAbs, 0o644, nil)
		fs.addFile(pycharmAbs, 0o644, nil)

		stateJSON := []byte(`{
			"version": 1,
			"tools": [
				{"productCode": "IU", "installLocation": "D:\\Apps\\JetBrains\\IntelliJ IDEA", "launchCommand": "D:\\Apps\\JetBrains\\IntelliJ IDEA\\bin\\idea64.exe", "displayName": "IntelliJ IDEA"},
				{"productCode": "WS", "installLocation": "D:\\Apps\\JetBrains\\WebStorm", "launchCommand": "bin\\webstorm64.exe", "displayName": "WebStorm"},
				{"productCode": "GO", "installLocation": "D:\\Apps\\JetBrains\\GoLand", "launchCommand": "bin\\goland64.exe", "displayName": "GoLand"},
				{"productCode": "PC", "installLocation": "D:\\Apps\\JetBrains\\PyCharm", "launchCommand": "bin\\pycharm64.exe", "displayName": "PyCharm Community"}
			]
		}`)

		snap := &windowsSnapshot{
			ToolboxTools: parseToolboxState(stateJSON),
			FS:           fs,
		}
		results := detectWindowsPresets(snap)

		for _, tc := range []struct {
			id   string
			path string
		}{
			{"intellij-idea", ideaAbs},
			{"webstorm", webstormAbs},
			{"goland", golandAbs},
			{"pycharm", pycharmAbs},
		} {
			ed := findRankedEditor(results, tc.id)
			require.NotNil(t, ed, tc.id)
			assert.True(t, ed.Available, tc.id)
			assert.Equal(t, tc.path, ed.Path, tc.id)
			assert.Equal(t, []string{"-e"}, ed.Args, tc.id)
			assert.True(t, ed.AutoSaveOnBlur, tc.id)
		}
	})

	t.Run("Versioned ProgramFiles glob picks newest version", func(t *testing.T) {
		fs := newMemDetectFS(true)
		older := `C:\Program Files\JetBrains\IntelliJ IDEA 2025.1\bin\idea64.exe`
		newer := `C:\Program Files\JetBrains\IntelliJ IDEA 2026.2\bin\idea64.exe`
		fs.addFile(older, 0o644, nil)
		fs.addFile(newer, 0o644, nil)

		snap := &windowsSnapshot{
			Env: map[string]string{
				"ProgramFiles": `C:\Program Files`,
			},
			FS: fs,
		}
		idea := findRankedEditor(detectWindowsPresets(snap), "intellij-idea")
		require.NotNil(t, idea)
		assert.True(t, idea.Available)
		assert.Equal(t, newer, idea.Path)
	})
}

func TestDetectDarwinPresetsAppBundleInfoPlistOpenTAndNoNotepadPP(t *testing.T) {
	fs := newMemDetectFS(false)

	// VS Code with XML Info.plist containing nested dict/array before CFBundleExecutable
	vscodePlist := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDocumentTypes</key>
	<array>
		<dict>
			<key>CFBundleTypeName</key>
			<string>Text</string>
		</dict>
	</array>
	<key>CFBundleExecutable</key>
	<string>Electron</string>
</dict>
</plist>`)
	fs.addFile("/Applications/Visual Studio Code.app/Contents/Info.plist", 0o644, vscodePlist)
	fs.addFile("/Applications/Visual Studio Code.app/Contents/MacOS/Electron", 0o755, nil)

	// Cursor in ~/Applications with binary plist (falls back to BundleFallbackRelExes)
	fs.addFile("/Users/alice/Applications/Cursor.app/Contents/Info.plist", 0o644, []byte("bplist00binarydata"))
	fs.addFile("/Users/alice/Applications/Cursor.app/Contents/MacOS/Cursor", 0o755, nil)

	// Zed installed via Homebrew (outside stripped GUI PATH)
	fs.addFile("/opt/homebrew/bin/zed", 0o755, nil)

	// IntelliJ IDEA via Toolbox state.json pointing to .app bundle
	fs.addFile("/Users/alice/Applications/JetBrains Toolbox/IntelliJ IDEA.app/Contents/MacOS/idea", 0o755, nil)

	// macOS open for system-text
	fs.addFile("/usr/bin/open", 0o755, nil)

	// Custom .app bundle for validateExecutableForOS("darwin", ...)
	customPlist := []byte(`<plist version="1.0"><dict><key>CFBundleExecutable</key><string>CustomBin</string></dict></plist>`)
	fs.addFile("/Applications/MyCustom.app/Contents/Info.plist", 0o644, customPlist)
	fs.addFile("/Applications/MyCustom.app/Contents/MacOS/CustomBin", 0o755, nil)

	// Non-executable file must be rejected on Darwin
	fs.addFile("/usr/local/bin/not-exec", 0o644, nil)

	snap := &darwinSnapshot{
		HomeDir:  "/Users/alice",
		PathDirs: []string{"/usr/bin"},
		ToolboxTools: []toolboxTool{
			{
				ProductCode:     "IU",
				InstallLocation: "/Users/alice/Applications/JetBrains Toolbox/IntelliJ IDEA.app",
				LaunchCommand:   "Contents/MacOS/idea",
			},
		},
		FS: fs,
	}

	results := detectDarwinPresets(snap)

	// Notepad++ MUST NOT appear on macOS.
	assert.Nil(t, findRankedEditor(results, "notepadpp"))

	vscode := findRankedEditor(results, "vscode")
	require.NotNil(t, vscode)
	assert.True(t, vscode.Available)
	assert.Equal(t, "/Applications/Visual Studio Code.app/Contents/MacOS/Electron", vscode.Path)

	cursor := findRankedEditor(results, "cursor")
	require.NotNil(t, cursor)
	assert.True(t, cursor.Available)
	assert.Equal(t, "/Users/alice/Applications/Cursor.app/Contents/MacOS/Cursor", cursor.Path)

	zed := findRankedEditor(results, "zed")
	require.NotNil(t, zed)
	assert.True(t, zed.Available)
	assert.Equal(t, "/opt/homebrew/bin/zed", zed.Path)

	idea := findRankedEditor(results, "intellij-idea")
	require.NotNil(t, idea)
	assert.True(t, idea.Available)
	assert.Equal(t, "/Users/alice/Applications/JetBrains Toolbox/IntelliJ IDEA.app/Contents/MacOS/idea", idea.Path)
	assert.Equal(t, []string{"-e"}, idea.Args)
	assert.True(t, idea.AutoSaveOnBlur)

	sysText := findRankedEditor(results, "system-text")
	require.NotNil(t, sysText)
	assert.True(t, sysText.Available)
	assert.Equal(t, "/usr/bin/open", sysText.Path)
	assert.Equal(t, []string{"-t"}, sysText.Args)

	// validateExecutableForOS("darwin", ...) resolves .app bundle to its binary!
	resolvedApp, err := validateExecutableForOS("darwin", "/Applications/MyCustom.app", fs)
	require.NoError(t, err)
	assert.Equal(t, "/Applications/MyCustom.app/Contents/MacOS/CustomBin", resolvedApp)

	// Non-executable file rejected on Darwin
	_, err = validateExecutableForOS("darwin", "/usr/local/bin/not-exec", fs)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "执行权限")

	// Plain non-.app directory rejected on Darwin
	_, err = validateExecutableForOS("darwin", "/Applications", fs)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "不能是目录")
}

func TestDetectLinuxPresetsPathLocalBinToolboxOptAndNoNotepadPP(t *testing.T) {
	fs := newMemDetectFS(false)
	fs.addFile("/usr/bin/code", 0o755, nil)
	fs.addFile("/home/bob/.local/bin/zed", 0o755, nil)
	fs.addFile("/snap/bin/subl", 0o755, nil)
	fs.addFile("/home/bob/.local/share/JetBrains/Toolbox/apps/goland/bin/goland", 0o755, nil)
	fs.addFile("/opt/webstorm-2025.3/bin/webstorm.sh", 0o755, nil)
	fs.addFile("/opt/webstorm-2026.1/bin/webstorm.sh", 0o755, nil)
	fs.addFile("/usr/local/bin/xdg-open", 0o755, nil)
	fs.addFile("/usr/bin/xdg-open", 0o755, nil)

	snap := &linuxSnapshot{
		HomeDir:  "/home/bob",
		PathDirs: []string{"/usr/local/bin", "/usr/bin"},
		ToolboxTools: []toolboxTool{
			{
				ProductCode:     "GO",
				InstallLocation: "/home/bob/.local/share/JetBrains/Toolbox/apps/goland",
				LaunchCommand:   "bin/goland",
			},
		},
		FS: fs,
	}

	results := detectLinuxPresets(snap)

	// Notepad++ MUST NOT appear on Linux.
	assert.Nil(t, findRankedEditor(results, "notepadpp"))

	vscode := findRankedEditor(results, "vscode")
	require.NotNil(t, vscode)
	assert.True(t, vscode.Available)
	assert.Equal(t, "/usr/bin/code", vscode.Path)

	zed := findRankedEditor(results, "zed")
	require.NotNil(t, zed)
	assert.True(t, zed.Available)
	assert.Equal(t, "/home/bob/.local/bin/zed", zed.Path)

	sublime := findRankedEditor(results, "sublime-text")
	require.NotNil(t, sublime)
	assert.True(t, sublime.Available)
	assert.Equal(t, "/snap/bin/subl", sublime.Path)

	goland := findRankedEditor(results, "goland")
	require.NotNil(t, goland)
	assert.True(t, goland.Available)
	assert.Equal(t, "/home/bob/.local/share/JetBrains/Toolbox/apps/goland/bin/goland", goland.Path)
	assert.Equal(t, []string{"-e"}, goland.Args)
	assert.True(t, goland.AutoSaveOnBlur)

	webstorm := findRankedEditor(results, "webstorm")
	require.NotNil(t, webstorm)
	assert.True(t, webstorm.Available)
	assert.Equal(t, "/opt/webstorm-2026.1/bin/webstorm.sh", webstorm.Path)

	// PATH xdg-open wins over /usr/bin/xdg-open
	sysText := findRankedEditor(results, "system-text")
	require.NotNil(t, sysText)
	assert.True(t, sysText.Available)
	assert.Equal(t, "/usr/local/bin/xdg-open", sysText.Path)
	assert.Empty(t, sysText.Args)
}

func TestDetectLinuxSystemTextFallbacks(t *testing.T) {
	t.Run("falls back to /bin/xdg-open when PATH and /usr/bin miss", func(t *testing.T) {
		fs := newMemDetectFS(false)
		fs.addFile("/bin/xdg-open", 0o755, nil)

		snap := &linuxSnapshot{HomeDir: "/home/bob", FS: fs}
		sysText := findRankedEditor(detectLinuxPresets(snap), "system-text")
		require.NotNil(t, sysText)
		assert.True(t, sysText.Available)
		assert.Equal(t, "/bin/xdg-open", sysText.Path)
	})
}

func TestParseInfoPlistExecutableRejectsPathTraversal(t *testing.T) {
	badPlist := []byte(`<plist version="1.0"><dict><key>CFBundleExecutable</key><string>../../bin/sh</string></dict></plist>`)
	assert.Empty(t, parseInfoPlistExecutable(badPlist))

	// Also verify reading a real XML Info.plist on disk via t.TempDir()
	tmp := t.TempDir()
	plistFile := filepath.Join(tmp, "Info.plist")
	goodPlist := []byte(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Zed</string></dict></plist>`)
	require.NoError(t, os.WriteFile(plistFile, goodPlist, 0o600))
	raw, err := osDetectFS{}.ReadFile(plistFile)
	require.NoError(t, err)
	assert.Equal(t, "Zed", parseInfoPlistExecutable(raw))
}
