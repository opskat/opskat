package external_edit_svc

const (
	builtInEditorPriority = 0
	customEditorPriority  = 500
)

type windowsKnownPath struct {
	EnvVar  string
	RelPath string
}

type cmdShimSpec struct {
	Cmd     string
	RelExes []string
}

type uninstallMatchRule struct {
	Prefixes []string
	Excludes []string
	RelExes  []string
	ExeNames []string
}

type windowsPresetSpec struct {
	AppPaths     []string
	Uninstall    *uninstallMatchRule
	PathExes     []string
	PathCmdShims []cmdShimSpec
	KnownPaths   []windowsKnownPath
	KnownGlobs   []windowsKnownPath
}

type darwinPresetSpec struct {
	Args                  []string
	AppBundles            []string
	BundleFallbackRelExes []string
	BinNames              []string
	KnownPaths            []string
}

type linuxPresetSpec struct {
	Args       []string
	BinNames   []string
	OptGlobs   []string
	KnownPaths []string
}

// editorPreset declaratively describes a Tier-1 built-in external editor preset
// across Windows, macOS, and Linux. Omitting an OS spec (nil) excludes the preset
// on that platform (for example, Notepad++ is Windows-only).
type editorPreset struct {
	ID             string
	Name           string
	Priority       int
	DefaultArgs    []string
	AutoSaveOnBlur bool
	ToolboxCodes   []string
	Windows        *windowsPresetSpec
	Darwin         *darwinPresetSpec
	Linux          *linuxPresetSpec
}

type rankedEditor struct {
	editor   Editor
	priority int
}

// tier1EditorPresets defines the curated external editor catalog ordered by
// explicit selection priority (lower ranks higher; custom editors sit at 500,
// ahead of the system-text fallback at 1000).
var tier1EditorPresets = []editorPreset{
	{
		ID:       "vscode",
		Name:     "VS Code",
		Priority: 10,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"code.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"microsoft visual studio code", "visual studio code"},
				Excludes: []string{"insiders"},
				RelExes:  []string{"Code.exe"},
				ExeNames: []string{"Code.exe"},
			},
			PathExes: []string{"Code.exe"},
			PathCmdShims: []cmdShimSpec{
				{Cmd: "code.cmd", RelExes: []string{"../Code.exe", "Code.exe"}},
			},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Microsoft VS Code\Code.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Microsoft VS Code\Code.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `Microsoft VS Code\Code.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Visual Studio Code.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Electron", "Contents/MacOS/Code"},
			BinNames:              []string{"code"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"code"},
			KnownPaths: []string{"/usr/share/code/code", "/opt/visual-studio-code/code"},
		},
	},
	{
		ID:       "cursor",
		Name:     "Cursor",
		Priority: 20,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Cursor.exe", "cursor.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"cursor"},
				RelExes:  []string{"Cursor.exe"},
				ExeNames: []string{"Cursor.exe"},
			},
			PathExes: []string{"Cursor.exe"},
			PathCmdShims: []cmdShimSpec{
				{Cmd: "cursor.cmd", RelExes: []string{"../Cursor.exe", "../../../Cursor.exe", "Cursor.exe"}},
			},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\cursor\Cursor.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Cursor\Cursor.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Cursor\Cursor.exe`},
				{EnvVar: "ProgramFiles", RelPath: `cursor\Cursor.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Cursor.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Cursor"},
			BinNames:              []string{"cursor"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"cursor"},
			KnownPaths: []string{"/opt/cursor/cursor"},
		},
	},
	{
		ID:       "windsurf",
		Name:     "Windsurf",
		Priority: 30,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Windsurf.exe", "windsurf.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"windsurf"},
				RelExes:  []string{"Windsurf.exe"},
				ExeNames: []string{"Windsurf.exe"},
			},
			PathExes: []string{"Windsurf.exe"},
			PathCmdShims: []cmdShimSpec{
				{Cmd: "windsurf.cmd", RelExes: []string{"../Windsurf.exe", "../../../Windsurf.exe", "Windsurf.exe"}},
			},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Windsurf\Windsurf.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Windsurf\Windsurf.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Windsurf.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Electron", "Contents/MacOS/Windsurf"},
			BinNames:              []string{"windsurf"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"windsurf"},
			KnownPaths: []string{"/usr/share/windsurf/windsurf", "/opt/windsurf/windsurf"},
		},
	},
	{
		ID:       "trae",
		Name:     "Trae",
		Priority: 40,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Trae.exe", "trae.exe", "Trae CN.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"trae"},
				RelExes:  []string{"Trae.exe", "Trae CN.exe"},
				ExeNames: []string{"Trae.exe", "Trae CN.exe"},
			},
			PathExes: []string{"Trae.exe", "Trae CN.exe"},
			PathCmdShims: []cmdShimSpec{
				{Cmd: "trae.cmd", RelExes: []string{"../Trae.exe", "../Trae CN.exe", "../../../Trae.exe", "Trae.exe"}},
			},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Trae\Trae.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Trae CN\Trae CN.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Trae\Trae.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Trae CN\Trae CN.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Trae.app", "Trae CN.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Electron", "Contents/MacOS/Trae"},
			BinNames:              []string{"trae"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"trae"},
			KnownPaths: []string{"/usr/share/trae/trae", "/opt/trae/trae"},
		},
	},
	{
		ID:       "antigravity",
		Name:     "Antigravity",
		Priority: 50,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Antigravity.exe", "antigravity.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"antigravity"},
				RelExes:  []string{"Antigravity.exe"},
				ExeNames: []string{"Antigravity.exe"},
			},
			// Explicitly exclude agy.exe (CLI agent, not the desktop editor).
			PathExes: []string{"Antigravity.exe"},
			PathCmdShims: []cmdShimSpec{
				{Cmd: "antigravity.cmd", RelExes: []string{"../Antigravity.exe", "../../../Antigravity.exe", "Antigravity.exe"}},
			},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\antigravity\Antigravity.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Antigravity\Antigravity.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Antigravity\Antigravity.exe`},
				{EnvVar: "ProgramFiles", RelPath: `antigravity\Antigravity.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Antigravity.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Electron", "Contents/MacOS/Antigravity"},
			BinNames:              []string{"antigravity"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"antigravity"},
			KnownPaths: []string{"/usr/share/antigravity/antigravity", "/opt/antigravity/antigravity"},
		},
	},
	{
		ID:       "vscode-insiders",
		Name:     "VS Code Insiders",
		Priority: 60,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Code - Insiders.exe", "code-insiders.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"microsoft visual studio code insiders", "visual studio code insiders"},
				RelExes:  []string{"Code - Insiders.exe"},
				ExeNames: []string{"Code - Insiders.exe"},
			},
			PathExes: []string{"Code - Insiders.exe"},
			PathCmdShims: []cmdShimSpec{
				{Cmd: "code-insiders.cmd", RelExes: []string{"../Code - Insiders.exe", "Code - Insiders.exe"}},
			},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Microsoft VS Code Insiders\Code - Insiders.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Microsoft VS Code Insiders\Code - Insiders.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `Microsoft VS Code Insiders\Code - Insiders.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Visual Studio Code - Insiders.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Electron", "Contents/MacOS/Code - Insiders"},
			BinNames:              []string{"code-insiders"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"code-insiders"},
			KnownPaths: []string{"/usr/share/code-insiders/code-insiders"},
		},
	},
	{
		ID:       "zed",
		Name:     "Zed",
		Priority: 70,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Zed.exe", "zed.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"zed"},
				RelExes:  []string{"Zed.exe", "zed.exe"},
				ExeNames: []string{"Zed.exe", "zed.exe"},
			},
			PathExes: []string{"Zed.exe", "zed.exe"},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Zed\Zed.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Zed\bin\zed.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Zed\Zed.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Zed.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/zed", "Contents/MacOS/cli"},
			BinNames:              []string{"zed"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"zed", "zeditor"},
			KnownPaths: []string{"/opt/zed.app/bin/zed"},
		},
	},
	{
		ID:       "sublime-text",
		Name:     "Sublime Text",
		Priority: 80,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"sublime_text.exe", "subl.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"sublime text"},
				RelExes:  []string{"sublime_text.exe"},
				ExeNames: []string{"sublime_text.exe", "subl.exe"},
			},
			PathExes: []string{"sublime_text.exe", "subl.exe"},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "ProgramFiles", RelPath: `Sublime Text\sublime_text.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Sublime Text 3\sublime_text.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `Sublime Text\sublime_text.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `Sublime Text 3\sublime_text.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Sublime Text\sublime_text.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Sublime Text.app"},
			BundleFallbackRelExes: []string{"Contents/SharedSupport/bin/subl", "Contents/MacOS/sublime_text"},
			BinNames:              []string{"subl", "sublime_text"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"subl", "sublime_text"},
			KnownPaths: []string{"/opt/sublime_text/sublime_text"},
		},
	},
	{
		ID:       "notepadpp",
		Name:     "Notepad++",
		Priority: 90,
		// Windows-only: Darwin and Linux specs are intentionally nil.
		Windows: &windowsPresetSpec{
			AppPaths: []string{"notepad++.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"notepad++"},
				RelExes:  []string{"notepad++.exe"},
				ExeNames: []string{"notepad++.exe"},
			},
			PathExes: []string{"notepad++.exe"},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "ProgramFiles", RelPath: `Notepad++\notepad++.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `Notepad++\notepad++.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Notepad++\notepad++.exe`},
			},
		},
	},
	{
		ID:             "intellij-idea",
		Name:           "IntelliJ IDEA",
		Priority:       100,
		DefaultArgs:    []string{"-e"},
		AutoSaveOnBlur: true,
		ToolboxCodes:   []string{"IU", "IC"},
		Windows: &windowsPresetSpec{
			AppPaths: []string{"idea64.exe", "idea.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"intellij idea"},
				RelExes:  []string{`bin\idea64.exe`, `bin\idea.exe`},
				ExeNames: []string{"idea64.exe", "idea.exe"},
			},
			PathExes: []string{"idea64.exe", "idea.exe"},
			KnownGlobs: []windowsKnownPath{
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\IntelliJ IDEA*\bin\idea64.exe`},
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\IntelliJ IDEA*\bin\idea.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `JetBrains\IntelliJ IDEA*\bin\idea64.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\IntelliJ IDEA*\bin\idea64.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"IntelliJ IDEA.app", "IntelliJ IDEA Ultimate.app", "IntelliJ IDEA CE.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/idea"},
			BinNames:              []string{"idea"},
		},
		Linux: &linuxPresetSpec{
			BinNames: []string{"idea", "intellij-idea-ultimate", "intellij-idea-community"},
			OptGlobs: []string{
				"/opt/idea*/bin/idea",
				"/opt/idea*/bin/idea.sh",
				"/opt/intellij-idea*/bin/idea",
				"/opt/intellij-idea*/bin/idea.sh",
			},
		},
	},
	{
		ID:             "webstorm",
		Name:           "WebStorm",
		Priority:       110,
		DefaultArgs:    []string{"-e"},
		AutoSaveOnBlur: true,
		ToolboxCodes:   []string{"WS"},
		Windows: &windowsPresetSpec{
			AppPaths: []string{"webstorm64.exe", "webstorm.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"webstorm"},
				RelExes:  []string{`bin\webstorm64.exe`, `bin\webstorm.exe`},
				ExeNames: []string{"webstorm64.exe", "webstorm.exe"},
			},
			PathExes: []string{"webstorm64.exe", "webstorm.exe"},
			KnownGlobs: []windowsKnownPath{
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\WebStorm*\bin\webstorm64.exe`},
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\WebStorm*\bin\webstorm.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `JetBrains\WebStorm*\bin\webstorm64.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\WebStorm*\bin\webstorm64.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"WebStorm.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/webstorm"},
			BinNames:              []string{"webstorm"},
		},
		Linux: &linuxPresetSpec{
			BinNames: []string{"webstorm"},
			OptGlobs: []string{
				"/opt/webstorm*/bin/webstorm",
				"/opt/webstorm*/bin/webstorm.sh",
				"/opt/WebStorm*/bin/webstorm",
				"/opt/WebStorm*/bin/webstorm.sh",
			},
		},
	},
	{
		ID:             "goland",
		Name:           "GoLand",
		Priority:       120,
		DefaultArgs:    []string{"-e"},
		AutoSaveOnBlur: true,
		ToolboxCodes:   []string{"GO"},
		Windows: &windowsPresetSpec{
			AppPaths: []string{"goland64.exe", "goland.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"goland"},
				RelExes:  []string{`bin\goland64.exe`, `bin\goland.exe`},
				ExeNames: []string{"goland64.exe", "goland.exe"},
			},
			PathExes: []string{"goland64.exe", "goland.exe"},
			KnownGlobs: []windowsKnownPath{
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\GoLand*\bin\goland64.exe`},
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\GoLand*\bin\goland.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `JetBrains\GoLand*\bin\goland64.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\GoLand*\bin\goland64.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"GoLand.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/goland"},
			BinNames:              []string{"goland"},
		},
		Linux: &linuxPresetSpec{
			BinNames: []string{"goland"},
			OptGlobs: []string{
				"/opt/goland*/bin/goland",
				"/opt/goland*/bin/goland.sh",
				"/opt/GoLand*/bin/goland",
				"/opt/GoLand*/bin/goland.sh",
			},
		},
	},
	{
		ID:             "pycharm",
		Name:           "PyCharm",
		Priority:       130,
		DefaultArgs:    []string{"-e"},
		AutoSaveOnBlur: true,
		ToolboxCodes:   []string{"PY", "PC"},
		Windows: &windowsPresetSpec{
			AppPaths: []string{"pycharm64.exe", "pycharm.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"pycharm"},
				RelExes:  []string{`bin\pycharm64.exe`, `bin\pycharm.exe`},
				ExeNames: []string{"pycharm64.exe", "pycharm.exe"},
			},
			PathExes: []string{"pycharm64.exe", "pycharm.exe"},
			KnownGlobs: []windowsKnownPath{
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\PyCharm*\bin\pycharm64.exe`},
				{EnvVar: "ProgramFiles", RelPath: `JetBrains\PyCharm*\bin\pycharm.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `JetBrains\PyCharm*\bin\pycharm64.exe`},
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\PyCharm*\bin\pycharm64.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"PyCharm.app", "PyCharm Professional.app", "PyCharm CE.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/pycharm"},
			BinNames:              []string{"pycharm"},
		},
		Linux: &linuxPresetSpec{
			BinNames: []string{"pycharm", "pycharm-professional", "pycharm-community"},
			OptGlobs: []string{
				"/opt/pycharm*/bin/pycharm",
				"/opt/pycharm*/bin/pycharm.sh",
				"/opt/PyCharm*/bin/pycharm",
				"/opt/PyCharm*/bin/pycharm.sh",
			},
		},
	},
	{
		ID:       "typora",
		Name:     "Typora",
		Priority: 140,
		Windows: &windowsPresetSpec{
			AppPaths: []string{"Typora.exe", "typora.exe"},
			Uninstall: &uninstallMatchRule{
				Prefixes: []string{"typora"},
				RelExes:  []string{"Typora.exe"},
				ExeNames: []string{"Typora.exe"},
			},
			PathExes: []string{"Typora.exe"},
			KnownPaths: []windowsKnownPath{
				{EnvVar: "LOCALAPPDATA", RelPath: `Programs\Typora\Typora.exe`},
				{EnvVar: "ProgramFiles", RelPath: `Typora\Typora.exe`},
				{EnvVar: "ProgramFiles(x86)", RelPath: `Typora\Typora.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			AppBundles:            []string{"Typora.app"},
			BundleFallbackRelExes: []string{"Contents/MacOS/Typora"},
			BinNames:              []string{"typora"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"typora"},
			KnownPaths: []string{"/usr/share/typora/Typora", "/opt/typora/Typora"},
		},
	},
	{
		ID:       "system-text",
		Name:     "System Text Editor",
		Priority: 1000,
		Windows: &windowsPresetSpec{
			KnownPaths: []windowsKnownPath{
				{EnvVar: "WINDIR", RelPath: `System32\notepad.exe`},
			},
		},
		Darwin: &darwinPresetSpec{
			Args:       []string{"-t"},
			KnownPaths: []string{"/usr/bin/open"},
		},
		Linux: &linuxPresetSpec{
			BinNames:   []string{"xdg-open"},
			KnownPaths: []string{"/usr/bin/xdg-open", "/bin/xdg-open"},
		},
	},
}

func reservedPresetIDs() map[string]struct{} {
	ids := make(map[string]struct{}, len(tier1EditorPresets)+1)
	ids[builtInEditorID] = struct{}{}
	for _, preset := range tier1EditorPresets {
		ids[preset.ID] = struct{}{}
	}
	return ids
}
