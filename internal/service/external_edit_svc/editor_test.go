package external_edit_svc

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/opskat/opskat/internal/bootstrap"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func createTestExecutable(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o700))
	require.NoError(t, os.WriteFile(p, []byte("#!/bin/sh\n"), 0o700))
	return p
}

func TestNormalizeCustomEditorsAllowsBuiltInNameAndPathWhileReservingIDs(t *testing.T) {
	h := newRebindHarness(t, func(int64) []string { return []string{"ssh-a"} })
	dir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	vsCodePath := createTestExecutable(t, dir, "Code"+ext)
	otherPath := createTestExecutable(t, dir, "Other"+ext)

	// Custom editor using a built-in preset's display name (e.g. "VS Code") and
	// even the same executable path as an available preset must succeed.
	h.svc.detectOSPresetsFn = func() []rankedEditor {
		return []rankedEditor{
			{editor: Editor{ID: "vscode", Name: "VS Code", Path: vsCodePath, BuiltIn: true, Available: true}, priority: 10},
		}
	}
	normalized, err := h.svc.normalizeCustomEditors([]bootstrap.ExternalEditorConfig{
		{ID: "my-vscode", Name: "VS Code", Path: vsCodePath, Args: []string{"--reuse-window"}},
	})
	require.NoError(t, err)
	require.Len(t, normalized, 1)
	assert.Equal(t, "VS Code", normalized[0].Name)
	assert.Equal(t, vsCodePath, normalized[0].Path)

	// Colliding with any reserved preset ID (including builtin and Windows-only presets) must be rejected.
	for _, reservedID := range []string{builtInEditorID, "vscode", "notepadpp", "intellij-idea", "system-text"} {
		_, err = h.svc.normalizeCustomEditors([]bootstrap.ExternalEditorConfig{
			{ID: reservedID, Name: "My Custom", Path: vsCodePath},
		})
		require.Error(t, err, "reservedID=%s", reservedID)
		assert.Contains(t, err.Error(), "重复的编辑器 ID")
	}

	// Duplicate custom names must still be rejected.
	_, err = h.svc.normalizeCustomEditors([]bootstrap.ExternalEditorConfig{
		{ID: "custom-a", Name: "My Editor", Path: vsCodePath},
		{ID: "custom-b", Name: "my editor", Path: otherPath},
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "重复的编辑器名称")

	// Duplicate custom paths must still be rejected.
	_, err = h.svc.normalizeCustomEditors([]bootstrap.ExternalEditorConfig{
		{ID: "custom-a", Name: "Editor A", Path: vsCodePath},
		{ID: "custom-b", Name: "Editor B", Path: vsCodePath},
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "重复的编辑器路径")
}

func TestValidateExecutableRejectsBatchAndCmdShims(t *testing.T) {
	dir := t.TempDir()
	cmdPath := createTestExecutable(t, dir, "code.cmd")
	batPath := createTestExecutable(t, dir, "code.bat")

	_, err := validateExecutable(cmdPath)
	require.Error(t, err)
	assert.Contains(t, err.Error(), ".cmd")

	_, err = validateExecutable(batPath)
	require.Error(t, err)
	assert.Contains(t, err.Error(), ".bat")
}

func TestDetectEditorsPriorityOrderingAndFirstAvailableFallback(t *testing.T) {
	h := newRebindHarness(t, func(int64) []string { return []string{"ssh-a"} })
	dir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	customExe := createTestExecutable(t, dir, "my-editor"+ext)

	t.Run("explicit priority order beats alphabetical and custom beats system-text", func(t *testing.T) {
		h.svc.detectOSPresetsFn = func() []rankedEditor {
			return []rankedEditor{
				{editor: Editor{ID: "system-text", Name: "System Text Editor", Path: "/sys/text", BuiltIn: true, Available: true}, priority: 1000},
				{editor: Editor{ID: "antigravity", Name: "Antigravity", Path: "/ag", BuiltIn: true, Available: true}, priority: 50},
				{editor: Editor{ID: "cursor", Name: "Cursor", Path: "", BuiltIn: true, Available: false}, priority: 20},
				{editor: Editor{ID: "vscode", Name: "VS Code", Path: "/vscode", BuiltIn: true, Available: true}, priority: 10},
				{editor: Editor{ID: "intellij-idea", Name: "IntelliJ IDEA", Path: "/idea", Args: []string{"-e"}, BuiltIn: true, Available: true, AutoSaveOnBlur: true}, priority: 100},
			}
		}

		editors := h.svc.detectEditors([]bootstrap.ExternalEditorConfig{
			{ID: "custom-1", Name: "Aardvark Custom", Path: customExe},
		}, "")

		gotIDs := make([]string, len(editors))
		for i, e := range editors {
			gotIDs[i] = e.ID
		}
		// Available sorted by priority: builtin(0) < vscode(10) < antigravity(50) < intellij-idea(100) < custom(500) < system-text(1000), then unavailable(cursor).
		assert.Equal(t, []string{"builtin", "vscode", "antigravity", "intellij-idea", "custom-1", "system-text", "cursor"}, gotIDs)
		assert.Equal(t, "vscode", firstAvailableEditorID(editors))
	})

	t.Run("custom editor beats system-text as implicit default when no Tier-1 editor is available", func(t *testing.T) {
		h.svc.detectOSPresetsFn = func() []rankedEditor {
			return []rankedEditor{
				{editor: Editor{ID: "vscode", Name: "VS Code", BuiltIn: true, Available: false}, priority: 10},
				{editor: Editor{ID: "system-text", Name: "System Text Editor", Path: "/sys/text", BuiltIn: true, Available: true}, priority: 1000},
			}
		}

		editors := h.svc.detectEditors([]bootstrap.ExternalEditorConfig{
			{ID: "custom-1", Name: "Zebra Custom", Path: customExe},
		}, "")

		assert.Equal(t, "custom-1", firstAvailableEditorID(editors))
	})

	t.Run("system-text is selected when no Tier-1 or custom editor is available", func(t *testing.T) {
		h.svc.detectOSPresetsFn = func() []rankedEditor {
			return []rankedEditor{
				{editor: Editor{ID: "vscode", Name: "VS Code", BuiltIn: true, Available: false}, priority: 10},
				{editor: Editor{ID: "system-text", Name: "System Text Editor", Path: "/sys/text", BuiltIn: true, Available: true}, priority: 1000},
			}
		}

		editors := h.svc.detectEditors(nil, "")
		assert.Equal(t, "system-text", firstAvailableEditorID(editors))
	})
}

func TestRecoverAndRereadResolveFreshEditorPathWithSnapshotFallback(t *testing.T) {
	h := newRebindHarness(t, func(int64) []string { return []string{"ssh-a"} })
	dir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	oldPath := createTestExecutable(t, dir, "old-editor"+ext)
	newPath := createTestExecutable(t, dir, "new-editor"+ext)

	h.cfg.ExternalEditDefaultEditorID = "custom-1"
	h.cfg.ExternalEditCustomEditors = []bootstrap.ExternalEditorConfig{
		{ID: "custom-1", Name: "My Editor", Path: oldPath, Args: []string{"--old"}},
	}

	recorder := recordLaunches(h)
	h.remote.SetFile("ssh-a", "/etc/app.conf", []byte("v1\n"), "/etc/app.conf")
	session, err := h.svc.Open(context.Background(), OpenRequest{
		AssetID:    101,
		SessionID:  "ssh-a",
		RemotePath: "/etc/app.conf",
		EditorID:   "custom-1",
	})
	require.NoError(t, err)
	require.Equal(t, []string{oldPath}, recorder.Calls())

	// User updates custom editor path in settings.
	h.cfg.ExternalEditCustomEditors = []bootstrap.ExternalEditorConfig{
		{ID: "custom-1", Name: "My Editor Updated", Path: newPath, Args: []string{"--new"}},
	}

	// Recover uses the freshly resolved editor path and refreshes session metadata.
	recovered, err := h.svc.Recover(session.ID)
	require.NoError(t, err)
	require.NotNil(t, recovered)
	calls := recorder.Calls()
	require.Len(t, calls, 2)
	assert.Equal(t, newPath, calls[1])
	assert.Equal(t, newPath, recovered.EditorPath)
	assert.Equal(t, "My Editor Updated", recovered.EditorName)

	// Reread also resolves the fresh editor path.
	h.remote.SetFile("ssh-a", "/etc/app.conf", []byte("v2\n"), "/etc/app.conf")
	res, err := h.svc.Resolve(context.Background(), session.ID, resolutionReread)
	require.NoError(t, err)
	require.NotNil(t, res)
	require.NotNil(t, res.Session)
	calls = recorder.Calls()
	require.Len(t, calls, 3)
	assert.Equal(t, newPath, calls[2])
	assert.Equal(t, newPath, res.Session.EditorPath)
	assert.Equal(t, "My Editor Updated", res.Session.EditorName)

	// When the editor ID is subsequently removed from settings, Recover falls back
	// to the session's snapshotted EditorPath/EditorArgs.
	h.cfg.ExternalEditCustomEditors = nil
	recoveredFallback, err := h.svc.Recover(session.ID)
	require.NoError(t, err)
	require.NotNil(t, recoveredFallback)
	calls = recorder.Calls()
	require.Len(t, calls, 4)
	assert.Equal(t, newPath, calls[3])
}

func TestSamePathForOSAndScheduleReconcileCaseInsensitivity(t *testing.T) {
	assert.True(t, samePathForOS("windows", `C:\Users\Alice\Tmp\`, `c:\users\alice\tmp`))
	assert.True(t, samePathForOS("windows", `D:/Work/Sub`, `d:\work\sub\`))
	assert.False(t, samePathForOS("windows", `C:\Users\Alice`, `C:\Users\Bob`))

	assert.True(t, samePathForOS("linux", "/tmp/work/", "/tmp/work"))
	assert.False(t, samePathForOS("linux", "/tmp/Work", "/tmp/work"))
	assert.False(t, samePathForOS("darwin", "/Users/Alice", "/users/alice"))
	assert.False(t, samePathForOS("windows", "", `C:\foo`))

	if runtime.GOOS == "windows" {
		h := newRebindHarness(t, func(int64) []string { return []string{"ssh-a"} })
		session := h.openSession(t, "ssh-a", "/etc/app.conf", "/etc/app.conf", []byte("initial\n"))

		// Trigger scheduleReconcile directly with altered casing without touching disk
		// so we deterministically verify scheduleReconcile itself (not fsnotify).
		altCasedPath := strings.ToLower(session.LocalPath)
		if altCasedPath == session.LocalPath {
			altCasedPath = strings.ToUpper(session.LocalPath)
		}
		h.svc.scheduleReconcile(altCasedPath)

		h.svc.mu.RLock()
		_, scheduled := h.svc.reconcileTimers[session.ID]
		h.svc.mu.RUnlock()
		assert.True(t, scheduled, "scheduleReconcile must schedule reconcile for differently-cased Windows workspace path")
	}
}

func TestGetSettingsLiveOSDetectionContract(t *testing.T) {
	h := newRebindHarness(t, func(int64) []string { return nil })
	h.cfg.ExternalEditDefaultEditorID = ""

	settings, err := h.svc.GetSettings()
	require.NoError(t, err)
	require.NotEmpty(t, settings.Editors)

	// Built-in editor is always first (priority 0, always available).
	assert.Equal(t, builtInEditorID, settings.Editors[0].ID)
	assert.True(t, settings.Editors[0].Available)
	assert.NotEmpty(t, settings.DefaultEditorID)

	for _, ed := range settings.Editors {
		if ed.Available {
			t.Logf("DETECTED id=%-16s name=%-20q default=%-5v blurSave=%-5v args=%v path=%s",
				ed.ID, ed.Name, ed.Default, ed.AutoSaveOnBlur, ed.Args, ed.Path)
		}
		if ed.Available && ed.ID != builtInEditorID {
			assert.NotEmpty(t, ed.Path, "available external editor %s must have Path", ed.ID)
			_, valErr := validateExecutable(ed.Path)
			assert.NoError(t, valErr, "available external editor %s path must pass validateExecutable: %s", ed.ID, ed.Path)
		}
	}

	if runtime.GOOS == "windows" {
		sysText := findEditor(settings.Editors, "system-text")
		require.NotNil(t, sysText)
		assert.True(t, sysText.Available)
		assert.NotNil(t, findEditor(settings.Editors, "notepadpp"))
	} else {
		assert.Nil(t, findEditor(settings.Editors, "notepadpp"))
	}
}
