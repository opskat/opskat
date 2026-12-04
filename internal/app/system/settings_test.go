package system

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/service/backup_svc"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

var (
	initBootstrapForSystemTestOnce sync.Once
	// systemTestDataDir 是这个包共用的数据目录，由 TestMain 在整包跑完后删除：
	// os.MkdirTemp 不会自动清理，夹具又必须比单个用例活得久，只能挂在进程收尾上。
	systemTestDataDir string
)

func initBootstrapForSystemTest(t *testing.T) {
	t.Helper()
	initBootstrapForSystemTestOnce.Do(func() {
		dataDir, err := os.MkdirTemp("", "opskat-system-test-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		systemTestDataDir = dataDir
		if _, err := bootstrap.LoadConfig(dataDir); err != nil {
			t.Fatalf("bootstrap.LoadConfig: %v", err)
		}
		credential_svc.SetDefault(credential_svc.New("system-test", []byte("1234567890abcdef")))
	})
}

// TestMain 在整包跑完后删除夹具的临时目录；用例里删会破坏共享夹具。
func TestMain(m *testing.M) {
	code := m.Run()
	if systemTestDataDir != "" {
		_ = os.RemoveAll(systemTestDataDir)
	}
	os.Exit(code)
}

func TestPathTraversesSymlink(t *testing.T) {
	t.Parallel()

	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("EvalSymlinks: %v", err)
	}
	realDir := filepath.Join(root, "real")
	if err := os.MkdirAll(filepath.Join(realDir, "sub"), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	linkDir := filepath.Join(root, "link")
	if err = os.Symlink(realDir, linkDir); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("creating symlinks on Windows requires developer mode or elevated privileges: %v", err)
		}
		t.Fatalf("Symlink: %v", err)
	}

	t.Run("real path returns false", func(t *testing.T) {
		t.Parallel()
		if pathTraversesSymlink(filepath.Join(realDir, "sub", "nested")) {
			t.Fatalf("real path should not report symlink")
		}
	})

	t.Run("path under symlink returns true", func(t *testing.T) {
		t.Parallel()
		if !pathTraversesSymlink(filepath.Join(linkDir, "sub", "nested")) {
			t.Fatalf("path under symlinked dir should report symlink")
		}
	})

	t.Run("symlink itself returns true", func(t *testing.T) {
		t.Parallel()
		if !pathTraversesSymlink(linkDir) {
			t.Fatalf("symlink target itself should report symlink")
		}
	})

	t.Run("nonexistent path under real dir returns false", func(t *testing.T) {
		t.Parallel()
		if pathTraversesSymlink(filepath.Join(realDir, "does", "not", "exist")) {
			t.Fatalf("nonexistent path under real dir should not report symlink")
		}
	})
}

func TestUninstallSkillRemovesUniversalTarget(t *testing.T) {
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{})

	universal := universalSkillDir(home)
	claudePlugin := claudePluginDir(home)
	for _, path := range []string{universal, claudePlugin} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatalf("MkdirAll %s: %v", path, err)
		}
		if err := os.WriteFile(filepath.Join(path, "marker.txt"), []byte("x"), 0o644); err != nil {
			t.Fatalf("WriteFile %s: %v", path, err)
		}
	}

	if err := s.UninstallSkill(universalSkillKey); err != nil {
		t.Fatalf("UninstallSkill universal: %v", err)
	}
	if _, err := os.Stat(universal); !os.IsNotExist(err) {
		t.Fatalf("universal target should be removed, stat err=%v", err)
	}
	if _, err := os.Stat(claudePlugin); err != nil {
		t.Fatalf("claude-code target should remain: %v", err)
	}
}

func TestUpdateInstalledSkillsOnlyReinstallsChangedTargets(t *testing.T) {
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{
		SkillMD:    "---\nname: opsctl\n---\n\n## Global Flags\n",
		CommandsMD: "current commands\n",
		InitMD:     "current init\n",
	})
	universalDir := universalSkillDir(home)
	if err := os.MkdirAll(universalDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(universalDir, "SKILL.md"), []byte("old skill\n"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	if err := s.updateInstalledSkills(home); err != nil {
		t.Fatalf("updateInstalledSkills: %v", err)
	}
	// universalDir is rooted in t.TempDir(), so the test controls the complete path.
	got, err := os.ReadFile(filepath.Join(universalDir, "references", "commands.md")) //nolint:gosec
	if err != nil {
		t.Fatalf("ReadFile updated commands: %v", err)
	}
	if string(got) != "current commands\n" {
		t.Fatalf("commands = %q, want current content", got)
	}
	if _, err := os.Stat(claudePluginDir(home)); !os.IsNotExist(err) {
		t.Fatalf("uninstalled Claude Code target should remain absent, stat err=%v", err)
	}

	skillPath := filepath.Join(universalDir, "SKILL.md")
	mtime := time.Unix(1_700_000_000, 0)
	if err := os.Chtimes(skillPath, mtime, mtime); err != nil {
		t.Fatalf("Chtimes current skill: %v", err)
	}
	if err := s.updateInstalledSkills(home); err != nil {
		t.Fatalf("second updateInstalledSkills: %v", err)
	}
	infoAfter, err := os.Stat(skillPath)
	if err != nil {
		t.Fatalf("Stat skill after second check: %v", err)
	}
	if !infoAfter.ModTime().Equal(mtime) {
		t.Fatal("unchanged installed skill should not be rewritten")
	}
}

func TestUpdateInstalledSkillsMigratesLegacyTargetsToUniversalDir(t *testing.T) {
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{
		SkillMD:    "---\nname: opsctl\n---\n\n## Global Flags\n",
		CommandsMD: "current commands\n",
		InitMD:     "current init\n",
	})

	legacy := []string{
		filepath.Join(home, ".codex", "skills", "opsctl"),
		filepath.Join(home, ".gemini", "extensions", "opsctl"),
		filepath.Join(home, ".config", "opencode", "skills", "opsctl"),
	}
	for _, dir := range legacy {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("MkdirAll %s: %v", dir, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("stale skill\n"), 0o644); err != nil {
			t.Fatalf("WriteFile %s: %v", dir, err)
		}
	}

	if err := s.updateInstalledSkills(home); err != nil {
		t.Fatalf("updateInstalledSkills: %v", err)
	}

	for _, dir := range legacy {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("legacy dir %s should be removed, stat err=%v", dir, err)
		}
	}
	// universalSkillDir is rooted in t.TempDir(), so the test controls the complete path.
	got, err := os.ReadFile(filepath.Join(universalSkillDir(home), "SKILL.md"))
	if err != nil {
		t.Fatalf("legacy install should be migrated to the universal dir: %v", err)
	}
	if !strings.Contains(string(got), "name: opsctl") {
		t.Fatalf("universal SKILL.md = %q, want current skill content", got)
	}
}

func TestUpdateInstalledSkillsSkipsMigrationWithoutLegacyInstall(t *testing.T) {
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{SkillMD: "---\nname: opsctl\n---\n\n## Global Flags\n"})

	if err := s.updateInstalledSkills(home); err != nil {
		t.Fatalf("updateInstalledSkills: %v", err)
	}
	if _, err := os.Stat(universalSkillDir(home)); !os.IsNotExist(err) {
		t.Fatalf("universal dir should not be created when nothing was installed, stat err=%v", err)
	}
}

func TestUninstallSkillHandlesUnknownAndMissingTargets(t *testing.T) {
	setTestHome(t)
	s := New(t.Context(), SkillContent{})

	if err := s.UninstallSkill("does-not-exist"); err == nil {
		t.Fatalf("unknown key should return error")
	}
	if err := s.UninstallSkill(universalSkillKey); err != nil {
		t.Fatalf("missing target should be treated as success: %v", err)
	}
}

func TestAntigravitySkillLifecycle(t *testing.T) {
	initBootstrapForSystemTest(t)
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{
		SkillMD:    "---\nname: opsctl\n---\n\n## Global Flags\n",
		CommandsMD: "commands doc\n",
		InitMD:     "init doc\n",
	})

	expectedDir := filepath.Join(home, ".gemini", "config", "skills", "opsctl")
	siblingDir := filepath.Join(home, ".gemini", "config", "skills", "other-skill")
	if err := os.MkdirAll(siblingDir, 0o755); err != nil {
		t.Fatalf("MkdirAll siblingDir: %v", err)
	}

	findTarget := func(info SkillInstallInfo) (SkillTarget, bool) {
		for _, target := range info.Standalone {
			if target.Key == "antigravity" {
				return target, true
			}
		}
		return SkillTarget{}, false
	}

	before := s.DetectSkills()
	target, ok := findTarget(before)
	if !ok {
		t.Fatalf("DetectSkills standalone missing antigravity target: %+v", before.Standalone)
	}
	if target.Installed {
		t.Fatalf("antigravity should not be installed initially")
	}
	if target.Path != expectedDir {
		t.Fatalf("antigravity path = %q, want %q", target.Path, expectedDir)
	}

	if err := s.InstallSkillTarget("antigravity"); err != nil {
		t.Fatalf("InstallSkillTarget antigravity: %v", err)
	}
	if _, err := os.Stat(universalSkillDir(home)); !os.IsNotExist(err) {
		t.Fatalf("installing standalone antigravity should not touch universal dir, stat err=%v", err)
	}

	skillBytes, err := os.ReadFile(filepath.Join(expectedDir, "SKILL.md")) //nolint:gosec // rooted in t.TempDir()
	if err != nil {
		t.Fatalf("ReadFile SKILL.md: %v", err)
	}
	if !strings.Contains(string(skillBytes), "## Data Directory") {
		t.Fatalf("SKILL.md should inject Data Directory, got %q", skillBytes)
	}
	for rel, want := range map[string]string{
		filepath.Join("references", "commands.md"): "commands doc\n",
		filepath.Join("references", "init.md"):     "init doc\n",
	} {
		got, readErr := os.ReadFile(filepath.Join(expectedDir, rel)) //nolint:gosec // rooted in t.TempDir()
		if readErr != nil {
			t.Fatalf("ReadFile %s: %v", rel, readErr)
		}
		if string(got) != want {
			t.Fatalf("%s = %q, want %q", rel, got, want)
		}
	}

	afterInstall, ok := findTarget(s.DetectSkills())
	if !ok || !afterInstall.Installed {
		t.Fatalf("antigravity should be detected as installed: %+v", afterInstall)
	}

	// updateInstalledSkills 应保留已安装的 Antigravity 目录（不误当旧版 Gemini 扩展清理），且在内容变化时更新。
	sUpdated := New(t.Context(), SkillContent{
		SkillMD:    "---\nname: opsctl\n---\n\n## Global Flags\n",
		CommandsMD: "updated commands doc\n",
		InitMD:     "init doc\n",
	})
	if err := sUpdated.updateInstalledSkills(home); err != nil {
		t.Fatalf("updateInstalledSkills: %v", err)
	}
	updatedCmds, err := os.ReadFile(filepath.Join(expectedDir, "references", "commands.md")) //nolint:gosec // rooted in t.TempDir()
	if err != nil {
		t.Fatalf("ReadFile updated commands.md: %v", err)
	}
	if string(updatedCmds) != "updated commands doc\n" {
		t.Fatalf("updated commands.md = %q, want %q", updatedCmds, "updated commands doc\n")
	}

	if err := s.UninstallSkill("antigravity"); err != nil {
		t.Fatalf("UninstallSkill antigravity: %v", err)
	}
	if _, err := os.Stat(expectedDir); !os.IsNotExist(err) {
		t.Fatalf("antigravity dir should be removed, stat err=%v", err)
	}
	if _, err := os.Stat(siblingDir); err != nil {
		t.Fatalf("sibling skill dir should remain untouched: %v", err)
	}
	afterUninstall, ok := findTarget(s.DetectSkills())
	if !ok || afterUninstall.Installed {
		t.Fatalf("antigravity should report uninstalled: %+v", afterUninstall)
	}
}

func TestWebDAVExportDefaultsRoundTripEncryptedPassword(t *testing.T) {
	initBootstrapForSystemTest(t)
	cfg := &bootstrap.AppConfig{
		WebDAVURL:      "https://example.com/dav/",
		WebDAVAuthType: string(backup_svc.WebDAVAuthNone),
	}
	if err := bootstrap.SaveConfig(cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	s := New(t.Context(), SkillContent{})
	// include 标志按原值持久化，与是否真的有 payload 可序列化无关。让标志与 payload 在
	// 两个方向上都不一致，以此锁定该独立性：快捷键标志为开但无 payload；主题标志为关但带 payload。
	opts := backup_svc.ExportOptions{
		IncludeCredentials:  true,
		IncludeForwards:     false,
		IncludePolicyGroups: true,
		IncludeShortcuts:    true,
		IncludeThemes:       false,
		CustomThemes:        `[{"name":"solarized"}]`,
	}

	if err := s.saveWebDAVExportDefaults("backup-password", opts); err != nil {
		t.Fatalf("saveWebDAVExportDefaults: %v", err)
	}
	if cfg.WebDAVExportPassword == "backup-password" {
		t.Fatalf("backup password should be encrypted at rest")
	}

	stored, err := s.GetWebDAVConfig()
	if err != nil {
		t.Fatalf("GetWebDAVConfig: %v", err)
	}
	if !stored.ExportDefaultsConfigured {
		t.Fatalf("export defaults should be marked configured")
	}
	if stored.ExportPassword != "backup-password" {
		t.Fatalf("export password = %q", stored.ExportPassword)
	}
	if !stored.ExportIncludeCredentials {
		t.Fatalf("include credentials should round-trip true")
	}
	if stored.ExportIncludeForwards {
		t.Fatalf("include forwards should round-trip false")
	}
	if !stored.ExportIncludePolicyGroups {
		t.Fatalf("include policy groups should round-trip true")
	}
	if !stored.ExportIncludeShortcuts {
		t.Fatalf("include shortcuts flag should round-trip true even with an empty shortcuts payload")
	}
	if stored.ExportIncludeThemes {
		t.Fatalf("include themes flag should round-trip false even when a custom themes payload is present")
	}
}

func TestClearWebDAVConfigClearsExportDefaults(t *testing.T) {
	initBootstrapForSystemTest(t)
	cfg := &bootstrap.AppConfig{
		WebDAVURL:                       "https://example.com/dav/",
		WebDAVAuthType:                  string(backup_svc.WebDAVAuthNone),
		WebDAVExportDefaultsConfigured:  true,
		WebDAVExportPassword:            "encrypted",
		WebDAVExportIncludeCredentials:  true,
		WebDAVExportIncludeForwards:     true,
		WebDAVExportIncludePolicyGroups: true,
		WebDAVExportIncludeShortcuts:    true,
		WebDAVExportIncludeThemes:       true,
	}
	if err := bootstrap.SaveConfig(cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	s := New(t.Context(), SkillContent{})
	if err := s.ClearWebDAVConfig(); err != nil {
		t.Fatalf("ClearWebDAVConfig: %v", err)
	}
	cfg = bootstrap.GetConfig()
	if cfg.WebDAVExportDefaultsConfigured || cfg.WebDAVExportPassword != "" || cfg.WebDAVExportIncludeCredentials || cfg.WebDAVExportIncludeForwards || cfg.WebDAVExportIncludePolicyGroups || cfg.WebDAVExportIncludeShortcuts || cfg.WebDAVExportIncludeThemes {
		t.Fatalf("WebDAV export defaults should be cleared: %#v", cfg)
	}
}

func TestUninstallSkillRemovesClaudeRegistration(t *testing.T) {
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{})
	pluginDir := claudePluginDir(home)
	pluginsDir := filepath.Join(home, ".claude", "plugins")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatalf("MkdirAll pluginDir: %v", err)
	}
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		t.Fatalf("MkdirAll pluginsDir: %v", err)
	}

	writeJSONFile(t, filepath.Join(pluginsDir, "installed_plugins.json"), map[string]any{
		"version": float64(2),
		"plugins": map[string]any{
			"opsctl@opskat": []any{
				map[string]any{"scope": "user", "installPath": pluginDir, "version": pluginVersion},
				map[string]any{"scope": "project", "installPath": "keep", "version": "9.9.9"},
			},
			"other@market": []any{map[string]any{"scope": "user"}},
		},
	})
	writeJSONFile(t, filepath.Join(pluginsDir, "known_marketplaces.json"), map[string]any{
		"opskat": map[string]any{"installLocation": claudeMarketplaceDir(home)},
		"other":  map[string]any{"installLocation": "keep"},
	})
	settingsFile := filepath.Join(home, ".claude", "settings.json")
	writeJSONFile(t, settingsFile, map[string]any{
		"theme": "dark",
		"enabledPlugins": map[string]any{
			"opsctl@opskat": true,
			"other@market":  true,
		},
		"extraKnownMarketplaces": map[string]any{
			"opskat": map[string]any{"source": map[string]any{"source": "directory"}},
			"other":  map[string]any{"source": map[string]any{"source": "directory"}},
		},
	})

	if err := s.UninstallSkill("claude-code"); err != nil {
		t.Fatalf("UninstallSkill claude-code: %v", err)
	}
	if _, err := os.Stat(pluginDir); !os.IsNotExist(err) {
		t.Fatalf("Claude plugin dir should be removed, stat err=%v", err)
	}
	if _, err := os.Stat(claudeMarketplaceDir(home)); !os.IsNotExist(err) {
		t.Fatalf("Claude marketplace dir should be removed, stat err=%v", err)
	}

	installed := readJSONMap(t, filepath.Join(pluginsDir, "installed_plugins.json"))
	plugins := installed["plugins"].(map[string]any)
	opsctlEntries := plugins["opsctl@opskat"].([]any)
	if len(opsctlEntries) != 1 || opsctlEntries[0].(map[string]any)["scope"] != "project" {
		t.Fatalf("user scope should be removed and project scope kept: %#v", opsctlEntries)
	}
	if _, ok := plugins["other@market"]; !ok {
		t.Fatalf("unrelated plugin registration should remain")
	}

	marketplaces := readJSONMap(t, filepath.Join(pluginsDir, "known_marketplaces.json"))
	if _, ok := marketplaces["opskat"]; ok {
		t.Fatalf("opskat marketplace should be removed")
	}
	if _, ok := marketplaces["other"]; !ok {
		t.Fatalf("unrelated marketplace should remain")
	}

	settings := readJSONMap(t, settingsFile)
	if settings["theme"] != "dark" {
		t.Fatalf("unrelated settings should remain: %#v", settings)
	}
	enabled := settings["enabledPlugins"].(map[string]any)
	if _, ok := enabled["opsctl@opskat"]; ok {
		t.Fatalf("opsctl enabled plugin should be removed")
	}
	if enabled["other@market"] != true {
		t.Fatalf("unrelated enabled plugin should remain: %#v", enabled)
	}
	extra := settings["extraKnownMarketplaces"].(map[string]any)
	if _, ok := extra["opskat"]; ok {
		t.Fatalf("opskat extra marketplace should be removed")
	}
	if _, ok := extra["other"]; !ok {
		t.Fatalf("unrelated extra marketplace should remain")
	}
}

func TestUninstallSkillSkipsSymlinkTarget(t *testing.T) {
	home := setTestHome(t)
	s := New(t.Context(), SkillContent{})
	realTarget := filepath.Join(home, "real-opsctl")
	if err := os.MkdirAll(realTarget, 0o755); err != nil {
		t.Fatalf("MkdirAll realTarget: %v", err)
	}
	linkParent := filepath.Join(home, ".agents", "skills")
	if err := os.MkdirAll(linkParent, 0o755); err != nil {
		t.Fatalf("MkdirAll linkParent: %v", err)
	}
	linkTarget := filepath.Join(linkParent, "opsctl")
	if err := os.Symlink(realTarget, linkTarget); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("creating symlinks on Windows requires developer mode or elevated privileges: %v", err)
		}
		t.Fatalf("Symlink: %v", err)
	}

	// 开发模式：目标是软链接时跳过删除且不报错（与安装侧一致）。
	if err := s.UninstallSkill(universalSkillKey); err != nil {
		t.Fatalf("symlink target should be skipped, got error: %v", err)
	}
	if _, err := os.Stat(realTarget); err != nil {
		t.Fatalf("real target should not be removed: %v", err)
	}
	if _, err := os.Lstat(linkTarget); err != nil {
		t.Fatalf("symlink should be left in place: %v", err)
	}
}

func setTestHome(t *testing.T) string {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("EvalSymlinks: %v", err)
	}
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOMEDRIVE", "")
	t.Setenv("HOMEPATH", "")
	return home
}

func writeJSONFile(t *testing.T, path string, value any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("MkdirAll %s: %v", path, err)
	}
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("Marshal %s: %v", path, err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatalf("WriteFile %s: %v", path, err)
	}
}

func readJSONMap(t *testing.T, path string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(path) //nolint:gosec // test helper reads temp files created by the test
	if err != nil {
		t.Fatalf("ReadFile %s: %v", path, err)
	}
	var value map[string]any
	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatalf("Unmarshal %s: %v", path, err)
	}
	return value
}
